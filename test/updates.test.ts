import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kvGet, openDb } from "../src/db.js";
import { Alerts } from "../src/alerts/alerts.js";
import { Health } from "../src/alerts/health.js";
import { setHostName } from "../src/host.js";
import { Research, makeSpool } from "../src/research.js";
import type { Report } from "../src/research-core.js";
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
    "notify: box needs a reboot it hasn't done",
  ]);
  assert.equal(sent.length, 3, "info stays quiet; each notify sent once");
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
  result = { status: "no_change" };
  assert.equal(await after(0.1), 2, "one that changed nothing is tried again in two days");
  result = { status: "failed" };
  assert.equal(await after(3), 2);
  writeFileSync(host, JSON.stringify({ updated_at: now / 1000, results: [{ component: "mormo-npm", current: "", latest: "", action: "vulnerable", detail: "1 high: x" }] }));
  assert.equal(await after(0.1), 3);
  assert.ok(kvGet(db, "updates.packages"));
});
