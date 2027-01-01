import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kvGet, kvSet, openDb } from "../src/db.js";
import { Alerts } from "../src/alerts/alerts.js";
import { Health } from "../src/alerts/health.js";
import { setHostName } from "../src/host.js";
import { Research, makeSpool } from "../src/research.js";
import type { Report } from "../src/research-core.js";
import { AutoShip, releaseNotes, routine } from "../src/autoship.js";
import { BROWSER, browserPin, judgeTrial, Updates } from "../src/updates.js";

test("mormo-host-update status becomes alerts, once each", async () => {
  setHostName("box");
  const dir = mkdtempSync(join(tmpdir(), "upd-"));
  const db = openDb(dir);
  const sent: string[] = [];
  const alerts = new Alerts({ db, send: async (t) => void sent.push(t), record: async () => {}, quiet: () => false });
  const file = join(dir, "status.json");
  const now = Date.now();
  writeFileSync(file, JSON.stringify({
    updated_at: Math.floor(now / 1000) - 3600,
    reboot_required_since: Math.floor(now / 1000) - 40 * 3600,
    unattended: { last_run: 0, errors: [] },
    results: [
      { component: "node", current: "24.22.3", latest: "26.13.1", action: "held", detail: "Node 26 LTS is out" },
      { component: "signal-cli", current: "0.14.10", latest: "0.14.11", action: "failed", detail: "signal-cli didn't come up on 0.14.11; rolled back" },
      { component: "lighthouse", current: "8.3.2", latest: "8.3.3", action: "updated", detail: "" },
      { component: "erigon", current: "3.8.1", latest: "4.0.0", action: "held", detail: "major version: needs a manual upgrade" },
      { component: "caddy", current: "2.11.9", latest: "2.11.9", action: "current", detail: "" },
      { component: "snapshots", current: "", latest: "", action: "failed", detail: "couldn't work out the date; nothing was deleted" },
    ],
  }));
  const h = new Health(db, alerts, [], join(dir, "nope.json"), file);
  await h.ingestUpdates(now);
  await h.ingestUpdates(now);
  const rows = db.prepare("SELECT severity, title FROM alerts ORDER BY id").all() as { severity: string; title: string }[];
  assert.deepEqual(rows.map((r) => `${r.severity}: ${r.title}`), [
    "info: Node.js (Mormo's runtime) 26.13.1 is out",
    "notify: signal-cli update to 0.14.11 failed",
    "info: Lighthouse updated to 8.3.3",
    "notify: Erigon 4.0.0 is out",
    "notify: Old deploy snapshots weren't cleaned up",
    "notify: box needs a reboot it hasn't done",
  ]);
  assert.equal(sent.length, 4, "info stays quiet; each notify sent once");
  writeFileSync(file, JSON.stringify({ updated_at: Math.floor(now / 1000), reboot_required_since: null, results: [{ component: "erigon", current: "3.8.1", latest: "4.0.0", action: "held", detail: "major version: needs a manual upgrade" }] }));
  await h.ingestUpdates(now);
  assert.deepEqual((db.prepare("SELECT title FROM alerts WHERE status = 'open' ORDER BY id").all() as { title: string }[]).map((r) => r.title), ["Lighthouse updated to 8.3.3", "Erigon 4.0.0 is out"], "what's over closes by itself");
});

// ── The browser and Mormo's packages (src/updates.ts) ───────────────────────

const H = "ab".repeat(32);
const DAY = 86400_000;
const good = { status: "passed", stdout: `${H}  bin/blood-browser\n[Learn more](https://iana.org/help/example-domains)\n“…” by Albert Einstein\n`, artifacts: [{ name: "page.jpg" }, { name: "page.pdf" }] } as unknown as Report;
const files = (name: string) => (name === "page.jpg" ? Buffer.from([0xff, 0xd8, 0xff, 0xe0]) : Buffer.from("%PDF-1.7"));

test("browser updates: a version is used only if it did everything asked of it", () => {
  assert.deepEqual(judgeTrial(good, files), { sha256: H });
  const bad: [string, Partial<Report>, typeof files?][] = [
    ["no hash", { stdout: "[Learn more](https://iana.org/help/example-domains) Einstein" }],
    ["a failed step", { status: "failed" }],
    ["a page's JavaScript didn't run", { stdout: `${H}  bin/blood-browser\n[Learn more](https://iana.org/help/example-domains)` }],
    ["no PDF", { artifacts: [{ name: "page.jpg" }] as Report["artifacts"] }],
    ["a picture that isn't one", {}, () => Buffer.from("%PDF-1.7")],
  ];
  for (const [why, o, f] of bad) assert.ok("problem" in judgeTrial({ ...good, ...o }, f ?? files), why);
  // It prints a hash of its own later on: the one taken before it ran is what counts.
  assert.deepEqual(judgeTrial({ ...good, stdout: `${good.stdout}${"cd".repeat(32)}  bin/blood-browser\n` }, files), { sha256: H });
});

test("browser updates: found, waited on, tried in the sandbox, and then used; a failing one is reported and never used", async () => {
  const dir = mkdtempSync(join(tmpdir(), "upd-"));
  const db = openDb(dir);
  const spool = join(dir, "spool");
  makeSpool(spool);
  let now = Date.UTC(2026, 11, 31);
  const research = new Research(spool, () => now);
  research.setupProblem = () => null;
  const published: Record<string, number> = { "0.1.9": now - 90 * DAY, "0.9.0": now - 2 * DAY, "0.9.1": now - 3600_000, "0.9.2-beta.1": now - 5 * DAY };
  const get = (async () => Response.json({ time: Object.fromEntries(Object.entries(published).map(([v, t]) => [v, new Date(t).toISOString()])), versions: Object.fromEntries(Object.keys(published).map((v) => [v, {}])) })) as unknown as typeof fetch;
  const raised: string[] = [];
  const alerts = { raise: async (a: { key: string; detail: string }) => raised.push(`${a.key}: ${a.detail}`), resolve: () => [] } as unknown as Alerts;
  const selfEdit = { available: false } as never;
  const u = new Updates({ db, research, selfEdit, alerts, dataDir: dir, hostFile: join(dir, "none"), now: () => now, get });
  const tick = async (ms = 11 * 60_000) => ((now += ms), await u.tick());
  const jobs = () => readdirSync(join(spool, "jobs")).map((f) => JSON.parse(readFileSync(join(spool, "jobs", f), "utf8")) as { id: string; source: { version: string } });
  const finish = (r: Partial<Report>) => {
    const { id } = jobs().at(-1)!;
    research.get = () => ({ state: "done", report: { ...good, ...r }, artifactDir: join(dir, "art") }) as unknown as ReturnType<Research["get"]>;
    return id;
  };
  mkdirSync(join(dir, "art"));
  for (const f of ["page.jpg", "page.pdf"]) writeFileSync(join(dir, "art", f), files(f));

  await tick();
  assert.deepEqual(jobs().map((j) => j.source.version), ["0.9.0"], "the newest that has been out a day, not a beta");
  assert.equal(browserPin(db).version, BROWSER.version, "not before its trial is done");
  finish({});
  await tick();
  assert.deepEqual(browserPin(db), { version: "0.9.0", sha256: H });

  await tick(2 * DAY); // 0.9.1 is old enough now
  finish({ status: "timed_out" as Report["status"] });
  await tick();
  assert.equal(browserPin(db).version, "0.9.0");
  assert.deepEqual(raised, [], "one bad release isn't worth a message");
  await tick(3 * DAY);
  assert.match(raised.join(), /browser-behind: It's on 0\.9\.0 and 0\.9\.1 is out\. 0\.9\.1 wasn't used: its trial ended as timed_out/);
});

test("package updates: one build a week, sooner for an advisory, never two at once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "upd-"));
  const db = openDb(dir);
  const host = join(dir, "status.json");
  let now = Date.UTC(2026, 11, 31);
  const queued: { title: string; kind?: string }[] = [];
  let result: object | undefined;
  const selfEdit = { available: true, queue: (title: string, _r: string, x: { kind?: string }) => queued.push({ title, ...x }), result: () => result, shipped: () => undefined, queued: () => (result ? [] : ["1", "2", "3"]) } as never;
  const u = new Updates({ db, research: { setupProblem: () => "off" } as never, selfEdit, alerts: { raise: async () => 0, resolve: () => [] } as never, dataDir: dir, hostFile: host, now: () => now });
  const after = async (days: number) => ((now += days * DAY), await u.tick(), queued.length);
  assert.equal(await after(0), 1);
  assert.equal(queued[0]!.kind, "update", "a build with no model in it");
  assert.equal(await after(8), 1, "the last one is still building");
  result = { status: "ready", finished_at: now / 1000 };
  assert.equal(await after(1), 1, "or waiting for its OK");
  kvSet(db, "selfedit.archived.1", "1");
  const row = () => JSON.stringify(u.status());
  assert.match(row(), /build #1 is archived/);
  assert.doesNotMatch(row(), /waits for your OK/, "an archived one isn't offered");
  result = { status: "no_change" };
  kvSet(db, "selfedit.archived.1", "");
  assert.equal(await after(0.1), 2, "one that changed nothing is tried again in two days");
  result = { status: "failed" };
  assert.equal(await after(3), 2);
  writeFileSync(host, JSON.stringify({ updated_at: now / 1000, results: [{ component: "mormo-npm", current: "", latest: "", action: "vulnerable", detail: "1 high: x" }] }));
  assert.equal(await after(0.1), 3);
  assert.ok(kvGet(db, "updates.packages"));
});

const part = (f: string, ...ls: string[]) => `diff --git a/${f} b/${f}\nindex 1..2\n--- a/${f}\n+++ b/${f}\n@@ -1 +1 @@\n${ls.join("\n")}\n`;
const LOCK = part("package-lock.json", '-      "version": "1.8.0",', '+      "version": "1.25.0",');
const PKG = part("package.json", '-  "version": "0.3.0",', '+  "version": "0.3.1",', '-    "@anthropic-ai/sdk": "^1.8.0",', '-    "bloodpdf": "1.2.3",', '+    "@anthropic-ai/sdk": "^1.25.0",', '+    "bloodpdf": "1.7.0",');
const passed = { status: "ready", typecheck: "pass", tests: "pass", evals: "pass" } as never;

test("package updates: only version numbers and hashes, within their majors, ever ship without the owner", () => {
  const pdf = (a: string, b: string) => part("src/pdf-export.ts", `-  "index.mjs": { type: "${a}", sha256: "${"0".repeat(64)}" },`, `+  "index.mjs": { type: "${b}", sha256: "${"1".repeat(64)}" },`);
  assert.deepEqual(routine(passed, PKG + LOCK + pdf("js", "js") + part("CHANGELOG.md", "+x")), { bumps: [{ name: "@anthropic-ai/sdk", from: "1.8.0", to: "1.25.0" }, { name: "bloodpdf", from: "1.2.3", to: "1.7.0" }] });
  const pin = (a: string, b: string) => part("package.json", `-    ${a}`, `+    ${b}`) + LOCK;
  for (const [why, diff] of [
    ["a new major", pin('"x": "^1.9.0",', '"x": "^2.0.0",')],
    ["a 0.x minor, which can break like a major", pin('"x": "^0.4.0",', '"x": "^0.5.0",')],
    ["an older version", pin('"x": "^1.9.0",', '"x": "^1.8.0",')],
    ["another package in its place", pin('"x": "^1.9.0",', '"y": "^1.9.1",')],
    ["a looser range", pin('"x": "1.9.0",', '"x": "^1.9.1",')],
    ["a version from elsewhere", pin('"x": "^1.9.0",', '"x": "github:x/y",')],
    ["a script", pin('"test": "a",', '"test": "b",')],
    ["a package added", part("package.json", '+    "x": "^1.0.0",') + LOCK],
    ["an install script", LOCK + part("package-lock.json", '+      "hasInstallScript": true,')],
    ["code", PKG + LOCK + part("src/main.ts", "+x")],
    ["code beside the hashes", LOCK + pdf("js", "html")],
    ["a renamed file", LOCK + "diff --git a/package.json b/src/x.ts\n"],
    ["nothing", ""],
  ]) assert.ok("problem" in routine(passed, diff!), why);
  for (const k of ["typecheck", "tests", "evals"]) assert.ok("problem" in routine({ ...(passed as object), [k]: "skipped" } as never, PKG + LOCK), k);
});

test("package updates: a routine one ships itself at night; the model, a rollback or the switch can only make it ask", async () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "upd-")));
  const approved: string[] = [];
  let hold: boolean | Error = false;
  const make = (enabled = true) => new AutoShip({ db, enabled, selfEdit: { diff: () => PKG + LOCK, approve: (id: string, h: string) => void approved.push(`${id} ${h}`), result: () => undefined } as never, review: async () => { if (hold instanceof Error) throw hold; return { hold, why: "bloodpdf changed hands" }; } });
  const a = make();
  const build = (id: string) => ({ ...(passed as object), id, diff_hash: `h${id}` }) as never;
  assert.equal(await a.take(build("1")), undefined);
  assert.deepEqual([a.ship(false, false), a.ship(true, true), approved], [undefined, undefined, []], "not by day, nor while something builds");
  assert.deepEqual([a.ship(true, false), a.ship(true, false), approved], ["1", undefined, ["1 h1"]], "once");

  hold = true;
  assert.equal(await a.take(build("2")), "bloodpdf changed hands");
  hold = new Error("overloaded");
  assert.match((await a.take(build("2")))!, /couldn't be checked/);
  hold = false;
  assert.match((await make(false).take(build("2")))!, /off/);
  assert.equal(a.outcome({ id: "1", status: "rolled_back", detail: "", at: 1 }), false, "the owner hears of it");
  assert.match((await a.take(build("2")))!, /rolled back/);
  assert.equal(a.ship(true, false), undefined);
  a.outcome({ id: "2", status: "shipped", detail: "", at: 1 });
  assert.equal(await a.take(build("3")), undefined, "until one the owner approved works");
  a.ship(true, false);
  kvSet(db, "updates.packages", "{}");
  assert.equal(a.outcome({ id: "3", status: "failed", detail: "main changed since this was built; ask Mormo to rebuild it", at: 1 }), true, "something else shipped first: built again, unsaid");
  assert.equal(kvGet(db, "updates.packages"), "null");
});

test("package updates: the notes read are the ones between the two versions", async () => {
  const get = (async (u: string) => new Response(JSON.stringify(String(u).includes("npmjs") ? { repository: { url: "git+https://github.com/o/r.git" } } : ["v1.2.0", "v1.3.0", "other@1.3.5", "v1.4.0", "v1.5.0"].map((t) => ({ tag_name: t, body: `notes ${t}` }))))) as unknown as typeof fetch;
  assert.equal(await releaseNotes({ name: "@o/thing", from: "1.2.0", to: "1.4.0" }, get), "v1.3.0\nnotes v1.3.0\n\nv1.4.0\nnotes v1.4.0");
});

test("package updates: a new major is built once it has settled, one at a time, and not again soon after a no", async () => {
  const dir = mkdtempSync(join(tmpdir(), "upd-"));
  const db = openDb(dir);
  let now = Date.UTC(2026, 11, 31);
  const day = (d: number) => new Date(now + d * DAY).toISOString();
  const packageFile = join(dir, "package.json");
  writeFileSync(packageFile, JSON.stringify({ dependencies: { left: "^10.6.0", same: "^3.1.0", young: "1.0.0", git: "github:x/y" }, devDependencies: { "@types/left": "^10.0.0", "@o/tool": "~4.0.0" } }));
  const reg: Record<string, { v: string; time: Record<string, string> }> = {
    left: { v: "11.4.1", time: { "10.0.0": day(-900), "11.0.0": day(-60), "11.4.1": day(-10) } }, same: { v: "3.9.0", time: {} }, young: { v: "2.0.1", time: { "2.0.0": day(-9), "2.0.1": day(-5) } }, "@o%2ftool": { v: "5.0.0", time: { "5.0.0": day(-40) } },
  };
  const get = (async (u: string) => {
    const [, name, latest] = /org\/([^/]+)(\/latest)?$/.exec(u)!;
    return new Response(JSON.stringify(latest ? { version: reg[name!]!.v } : { time: reg[name!]!.time }));
  }) as unknown as typeof fetch;
  const queued: string[] = [];
  let result: object | undefined;
  const selfEdit = { available: true, queue: (_t: string, _r: string, x: { kind?: string; target?: string }) => (x.kind === "major" ? queued.push(x.target!) : 99), result: (id: string) => (id === "99" ? { status: "no_change" } : result), shipped: () => undefined, queued: () => [] } as never;
  const u = new Updates({ db, research: { setupProblem: () => "off" } as never, selfEdit, alerts: { raise: async () => 0, resolve: () => [] } as never, dataDir: dir, hostFile: join(dir, "x"), packageFile, settle_ms: 15 * 60_000, now: () => now, get });
  await u.tick();
  now += 14 * 60_000;
  await u.tick();
  assert.equal(queued.length, 0, "a deploy by hand gets time to be pushed first");
  now += 60_000;
  const after = async (days: number) => ((now += days * DAY), await u.tick(), queued.at(-1));
  assert.equal(await after(0), "@o/tool@5.0.0");
  result = { status: "ready", finished_at: now / 1000 };
  await after(8);
  assert.equal(queued.length, 1, "the first is waiting for its ship");
  result = { status: "failed" };
  assert.equal(await after(1), "left@11.4.1", "a failed one makes way, and isn't tried again yet");
  assert.equal(u.retryMajor("2"), true);
  await after(0.1);
  assert.deepEqual(queued.slice(1), ["left@11.4.1", "left@11.4.1"], "unless its ship lost a race");
  // Node comes from the host updater, once it's there to test on.
  writeFileSync(join(dir, "x"), JSON.stringify({ updated_at: now / 1000, results: [{ component: "node", current: "24.9.0", latest: "26.1.0", action: "ready", detail: "" }] }));
  assert.equal(await after(0.01), "node@26.1.0", "without waiting for the next look at npm");
});
