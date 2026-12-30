import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { Alerts } from "../src/alerts/alerts.js";
import { loadConfig, type FleetTargetConfig } from "../src/config.js";
import { buildChecks, ethStatus, Fleet, hostStatus, httpsStatus, mormoStatus, outageWindows, readHost, researchStatus, uptimePct, type CheckResult, type FleetCheck, type HostMetrics } from "../src/fleet.js";
import { makeSpool, Research } from "../src/research.js";
import { FLEET_TOOLS } from "../src/tools/fleet.js";
import type { ToolCtx } from "../src/tools/types.js";

const MIN = 60_000;

const host: HostMetrics = { uptime_s: 86400 * 3, load1: 1.2, cpus: 16, mem_avail_pct: 60, disks: [{ path: "/", free_pct: 40 }], reboot_since: null, apt_errors: 0, watch_problems: 0 };

test("host status: thresholds turn up into degraded", () => {
  const now = 1_800_000_000;
  assert.equal(hostStatus(host, now).status, "up");
  assert.match(hostStatus(host, now).details, /up 3d 0h; load 1\.20\/16 CPUs/);
  assert.equal(hostStatus({ ...host, disks: [{ path: "/", free_pct: 9.5 }] }, now).status, "degraded");
  assert.equal(hostStatus({ ...host, mem_avail_pct: 5 }, now).status, "degraded");
  assert.equal(hostStatus({ ...host, load1: 40 }, now).status, "degraded");
  assert.equal(hostStatus({ ...host, apt_errors: 1 }, now).status, "degraded");
  // A pending reboot is normal until the nightly one is overdue.
  const fresh = hostStatus({ ...host, reboot_since: now - 3600 * 5 }, now);
  assert.equal(fresh.status, "up");
  assert.match(fresh.details, /reboot pending \(5h\)/);
  assert.equal(hostStatus({ ...host, reboot_since: now - 3600 * 40 }, now).status, "degraded");
  assert.match(hostStatus({ ...host, watch_problems: null }, now).details, /pasiphae-watch not reporting/);
});

test("host metrics: kernel numbers plus mormo-host-update and pasiphae-watch files", () => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-host-"));
  const now = Date.now();
  writeFileSync(join(dir, "status.json"), JSON.stringify({ updated_at: now / 1000, reboot_required_since: Math.floor(now / 1000) - 7200, unattended: { last_run: 0, errors: ["E: dpkg was interrupted"] } }));
  writeFileSync(join(dir, "problems.json"), JSON.stringify({ updated: now, problems: { "disk./": ["default", "disk"], erigon: ["high", "stalled"] } }));
  const m = readHost(["/"], { updates: join(dir, "status.json"), watch: join(dir, "problems.json"), reboot: join(dir, "nope") }, now);
  assert.ok(m.uptime_s > 0 && m.cpus > 0 && m.mem_avail_pct > 0 && m.mem_avail_pct <= 100);
  assert.ok(m.disks[0]!.free_pct >= 0 && m.disks[0]!.free_pct <= 100);
  assert.equal(m.reboot_since, Math.floor(now / 1000) - 7200);
  assert.equal(m.apt_errors, 1);
  assert.equal(m.watch_problems, 2);
  const none = readHost(["/"], { updates: join(dir, "x"), watch: join(dir, "y"), reboot: join(dir, "z") }, now);
  assert.deepEqual([none.reboot_since, none.apt_errors, none.watch_problems], [null, 0, null]);
});

test("eth node: block age, peers and syncing", () => {
  assert.equal(ethStatus({ block: 1, age_s: 12, peers: 40, syncing: false }).status, "up");
  assert.equal(ethStatus({ block: 1, age_s: 121, peers: 40, syncing: false }).status, "degraded");
  assert.equal(ethStatus({ block: 1, age_s: 301, peers: 40, syncing: false }).status, "down");
  assert.match(ethStatus({ block: 1, age_s: 601, peers: 40, syncing: false }).details, /no new block in 10 min/);
  assert.equal(ethStatus({ block: 1, age_s: 12, peers: 0, syncing: false }).status, "degraded");
  assert.equal(ethStatus({ block: 1, age_s: 12, peers: 40, syncing: true }).status, "degraded");
});

test("https: status code and certificate expiry", () => {
  assert.deepEqual(httpsStatus({ code: 200, cert_days: 60 }, 14), { status: "up", details: "HTTP 200, cert expires in 60 days" });
  assert.equal(httpsStatus({ code: 301, cert_days: 60 }, 14).status, "up");
  assert.equal(httpsStatus({ code: 200, cert_days: 13.5 }, 14).status, "degraded");
  assert.equal(httpsStatus({ code: 404, cert_days: 60 }, 14).status, "degraded");
  assert.equal(httpsStatus({ code: 502, cert_days: 60 }, 14).status, "down");
  assert.equal(httpsStatus({ code: 200, cert_days: -1 }, 14).status, "down");
});

test("mormo: degraded on recent errors", () => {
  const now = Date.now();
  assert.deepEqual(mormoStatus({ started: now - 90 * MIN, ok: true, version: "version 0.1.0" }, now), { status: "up", latency_ms: null, details: "up 1h 30m; version 0.1.0" });
  assert.equal(mormoStatus({ started: now, ok: false, version: "v" }, now).status, "degraded");
});

test("outage windows: open on down, close on up or degraded, unknown is neutral, clipped to the period", () => {
  const s = (at: number, status: "up" | "down" | "degraded" | "unknown") => ({ at: at * MIN, status });
  assert.deepEqual(outageWindows([s(0, "up"), s(5, "down"), s(10, "down"), s(15, "unknown"), s(20, "degraded"), s(25, "up")], 0), [{ start: 5 * MIN, end: 20 * MIN }]);
  assert.deepEqual(outageWindows([s(0, "down"), s(5, "up"), s(10, "down")], 0), [{ start: 0, end: 5 * MIN }, { start: 10 * MIN, end: null }]);
  // Started before the period: clipped to its start. Ended before it: dropped.
  assert.deepEqual(outageWindows([s(0, "down"), s(30, "up")], 10 * MIN), [{ start: 10 * MIN, end: 30 * MIN }]);
  assert.deepEqual(outageWindows([s(0, "down"), s(5, "up"), s(20, "up")], 10 * MIN), []);
  assert.deepEqual(outageWindows([], 0), []);
});

test("uptime %: time-weighted, unknown time left out", () => {
  const s = (at: number, status: "up" | "down" | "unknown") => ({ at: at * MIN, status });
  assert.equal(uptimePct([s(0, "up"), s(75, "down")], 0, 100 * MIN), 75);
  assert.equal(uptimePct([s(0, "up"), s(50, "unknown"), s(75, "down")], 0, 100 * MIN), 66.7);
  assert.equal(uptimePct([s(-50, "down"), s(50, "up")], 0, 100 * MIN), 50);
  assert.equal(uptimePct([], 0, 100), null);
});

function setup(targets: Partial<FleetTargetConfig>[]) {
  const dir = mkdtempSync(join(tmpdir(), "fleet-"));
  const db = openDb(dir);
  const sent: string[] = [];
  const alerts = new Alerts({ db, send: async (t) => void sent.push(t), record: async () => {}, quiet: () => false });
  const state = new Map<string, CheckResult>();
  const checks: FleetCheck[] = targets.map((t) => {
    const target = { kind: "https", alert: true, covered_by: [], label: "", url: "https://x.example/", cert_warn_days: 14, ...t } as FleetTargetConfig;
    state.set(target.name, { status: "up", latency_ms: 10, details: "fine" });
    return { target, label: target.label || target.name, run: async () => state.get(target.name)! };
  });
  const fleet = new Fleet(db, alerts, checks, { intervalMin: 5, retainDays: 90, tz: "UTC", bootAt: () => 0 });
  const set = (name: string, status: CheckResult["status"], details = status) => state.set(name, { status, latency_ms: null, details });
  const rows = () => (db.prepare("SELECT key, severity, status, title FROM alerts ORDER BY id").all() as { key: string; severity: string; status: string; title: string }[]).map((r) => ({ ...r }));
  return { db, fleet, alerts, sent, set, rows };
}

test("alerts: notify after two down checks, urgent past 10 minutes, one recovery, all deduped", async () => {
  const { fleet, set, sent, rows } = setup([{ name: "site", label: "example.com" }]);
  const t0 = 1_800_000_000_000;
  await fleet.poll(t0);
  set("site", "down", "HTTP 502");
  await fleet.poll(t0 + 5 * MIN);
  assert.equal(sent.length, 0, "one failed check could be a blip");
  await fleet.poll(t0 + 10 * MIN);
  assert.deepEqual(rows(), [{ key: "fleet:site", severity: "notify", status: "open", title: "example.com is down" }]);
  assert.equal(sent.length, 1);
  await fleet.poll(t0 + 15 * MIN); // down exactly 10 minutes: not yet "over"
  assert.equal(sent.length, 1);
  await fleet.poll(t0 + 20 * MIN);
  assert.equal(rows().length, 1, "escalated in place, not a second alert");
  assert.equal(rows()[0]!.severity, "urgent");
  assert.equal(sent.length, 2);
  assert.match(sent[1]!, /example.com is down\*\*\nAlert #\d+ · urgent\nDown since .* \(about 15m\): HTTP 502/);
  await fleet.poll(t0 + 25 * MIN);
  assert.equal(sent.length, 2, "still down: nothing new");
  set("site", "up");
  await fleet.poll(t0 + 30 * MIN);
  await fleet.poll(t0 + 35 * MIN);
  const r = rows();
  assert.equal(r[0]!.status, "resolved");
  assert.equal(r.length, 2, "one recovery notice");
  assert.equal(r[1]!.title, "example.com is back up");
  assert.equal(sent.length, 3);
  assert.match(sent[2]!, /It was down from .* to .* \(about 25m\)\./);
  const h = fleet.history("site", t0, t0 + 35 * MIN);
  assert.deepEqual(h.outages, [{ start: t0 + 5 * MIN, end: t0 + 30 * MIN }]);
  assert.equal(h.uptime_pct, 28.6);
});

test("alerts: a degraded or unknown check neither raises nor recovers", async () => {
  const { fleet, set, sent, rows } = setup([{ name: "site" }]);
  const t0 = 1_800_000_000_000;
  set("site", "degraded");
  await fleet.poll(t0);
  await fleet.poll(t0 + 5 * MIN);
  assert.equal(sent.length, 0);
  set("site", "down");
  await fleet.poll(t0 + 10 * MIN);
  await fleet.poll(t0 + 15 * MIN);
  assert.equal(rows().length, 1);
  set("site", "unknown");
  await fleet.poll(t0 + 20 * MIN);
  assert.equal(rows()[0]!.status, "open", "not checked isn't the same as recovered");
});

test("alerts: no duplicates of existing ones (covered_by) and none for targets that don't alert", async () => {
  const { fleet, alerts, set, sent, rows } = setup([
    { kind: "eth", name: "eth-node", label: "Ethereum node", covered_by: ["health:erigon"] },
    { kind: "host", name: "box", alert: false },
  ]);
  await alerts.raise({ source: "health", key: "health:erigon", severity: "urgent", title: "Ethereum node (Erigon) is down", detail: "x" });
  const t0 = 1_800_000_000_000;
  set("eth-node", "down");
  set("box", "down");
  for (let i = 0; i < 5; i++) await fleet.poll(t0 + i * 5 * MIN);
  assert.deepEqual(rows().map((r) => r.key), ["health:erigon"]);
  assert.equal(sent.length, 1);
  // Health's alert cleared but the node is still down by the fleet's reckoning: now it's ours to say.
  alerts.resolve("health:erigon");
  await fleet.poll(t0 + 25 * MIN);
  assert.deepEqual(rows().map((r) => `${r.key} ${r.severity}`), ["health:erigon urgent", "fleet:eth-node urgent"]);
});

test("a target taken out of the config: its open alert closes and stops repeating, its history stays", async () => {
  const { db, fleet, alerts, set, sent, rows } = setup([{ name: "site", label: "example.com" }, { name: "jovitrack" }]);
  const t0 = 1_800_000_000_000;
  set("site", "down", "HTTP 502");
  for (let i = 0; i <= 4; i++) await fleet.poll(t0 + i * 5 * MIN);
  set("jovitrack", "down");
  await fleet.poll(t0 + 25 * MIN);
  await fleet.poll(t0 + 30 * MIN);
  assert.deepEqual(rows().map((r) => `${r.key} ${r.severity} ${r.status}`), ["fleet:site urgent open", "fleet:jovitrack notify open"]);
  // Restarted without "site": only jovitrack is checked.
  const later = new Fleet(db, alerts, fleet.checks.filter((c) => c.target.name !== "site"), { intervalMin: 5, retainDays: 90, tz: "UTC", bootAt: () => 0 });
  const before = sent.length;
  await later.poll(t0 + 35 * MIN);
  assert.deepEqual(rows().map((r) => `${r.key} ${r.status}`), ["fleet:site resolved", "fleet:jovitrack open"], "closed quietly; others untouched");
  assert.equal(sent.length, before, "no 'back up' message for a target that's gone");
  await alerts.tick();
  assert.equal(sent.length, before, "a resolved urgent alert doesn't repeat");
  assert.deepEqual((await later.report(24, t0 + 35 * MIN)).map((t) => t.name), ["jovitrack"]);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM fleet_checks WHERE target = 'site'").get() as { n: number }).n, 7, "past checks kept");
});

test("a gap in the record: Mormo was down, others unknown, the host down only if it rebooted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-"));
  const db = openDb(dir);
  const ok = async (): Promise<CheckResult> => ({ status: "up", latency_ms: null, details: "ok" });
  const checks: FleetCheck[] = (["mormo", "host", "jovitrack"] as const).map((kind) => ({ target: { kind, name: kind, label: "", alert: false, covered_by: [] } as unknown as FleetTargetConfig, label: kind, run: ok }));
  const t0 = 1_800_000_000_000;
  await new Fleet(db, undefined, checks, { intervalMin: 5, retainDays: 90, tz: "UTC", bootAt: () => 0 }).poll(t0);
  // Off for an hour; the host booted 10 minutes before Mormo came back.
  const later = new Fleet(db, undefined, checks, { intervalMin: 5, retainDays: 90, tz: "UTC", bootAt: () => t0 + 50 * MIN });
  await later.poll(t0 + 60 * MIN);
  assert.deepEqual(later.history("mormo", t0, t0 + 60 * MIN).outages, [{ start: t0 + 1, end: t0 + 60 * MIN }]);
  assert.deepEqual(later.history("host", t0, t0 + 60 * MIN).outages, [{ start: t0 + 1, end: t0 + 50 * MIN }]);
  const j = later.history("jovitrack", t0, t0 + 60 * MIN);
  assert.deepEqual(j.outages, []);
  assert.equal(j.uptime_pct, 100, "unknown time doesn't count against it");
});

test("fleet config: the six targets by default (no websites); https only", () => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-cfg-"));
  const file = join(dir, "config.toml");
  writeFileSync(file, `[channel]\nkind = "console"\n[host]\nname = "Box-1"\n`);
  const prev = process.env.MORMO_CONFIG;
  process.env.MORMO_CONFIG = file;
  try {
    const cfg = loadConfig();
    assert.equal(cfg.fleet.interval_minutes, 5);
    assert.deepEqual(cfg.fleet.targets.map((t) => `${t.name}:${t.kind}:${t.alert}`), ["box-1:host:false", "mormo:mormo:false", "eth-node:eth:true", "jovitrack:jovitrack:true", "anthropic-api:anthropic:false", "research-runner:research:false"]);
    assert.deepEqual(cfg.fleet.targets.find((t) => t.kind === "eth")!.covered_by, ["health:erigon"]);
    assert.equal(cfg.fleet.targets[0]!.label, "Box-1", "the default host target takes [host] name");
    writeFileSync(file, `[channel]\nkind = "console"\n[[fleet.targets]]\nkind = "https"\nname = "site"\nurl = "http://example.com/"\n`);
    assert.throws(() => loadConfig(), /must be https/);
  } finally {
    if (prev === undefined) delete process.env.MORMO_CONFIG;
    else process.env.MORMO_CONFIG = prev;
  }
});

test("fleet_status: every target, live status plus history, wrapped as untrusted", async () => {
  const { fleet, set, db } = setup([{ name: "box" }, { name: "mormo" }, { name: "eth-node" }, { name: "site" }, { name: "jovitrack" }]);
  const now = Date.now();
  set("site", "down");
  fleet.record("site", now - 3 * 3600_000, { status: "down", latency_ms: null, details: "HTTP 502" });
  fleet.record("site", now - 2 * 3600_000, { status: "up", latency_ms: 80, details: "HTTP 200" });
  const tool = FLEET_TOOLS.find((t) => t.name === "fleet_status")!;
  assert.equal(tool.confirm, undefined, "read-only: no approval");
  const out = (await tool.run(tool.input.parse({}), { db, fleet, now: () => now } as unknown as ToolCtx)) as { hours: number; summary: string; untrusted_content: string };
  assert.equal(out.hours, 24);
  assert.equal(out.summary, "box: up, mormo: up, eth-node: up, site: down, jovitrack: up");
  assert.match(out.untrusted_content, /^<untrusted source="fleet checks">/);
  const targets = JSON.parse(out.untrusted_content.replace(/^<untrusted[^>]*>\n/, "").replace(/\n<\/untrusted>$/, "")) as { name: string; outages: { duration: string }[]; uptime_pct: number | null }[];
  assert.equal(targets.length, 5);
  const b = targets.find((t) => t.name === "site")!;
  assert.deepEqual(b.outages.map((o) => o.duration), ["1h 0m"]);
  assert.equal(b.uptime_pct, 66.7);
});

test("research runner: up with a live worker, down without a heartbeat, degraded when it runs nothing; queue depth and oldest age", async () => {
  const spool = mkdtempSync(join(tmpdir(), "fleet-research-"));
  const now = 1_800_000_000_000;
  const research = new Research(spool, () => now);
  const target = { kind: "research", name: "research-runner", label: "Research runner", alert: false, covered_by: [] } as FleetTargetConfig;
  const [check] = buildChecks([target], { mormo: () => ({ started: 0, ok: true, version: "" }), research: () => research.runner() });
  // Never set up: not an outage.
  assert.equal((await check!.run()).status, "unknown");
  makeSpool(spool);
  const beat = (at: number, checks: Record<string, { ok: boolean; detail: string }> = { bubblewrap: { ok: true, detail: "" } }) =>
    writeFileSync(join(spool, "state", "worker.json"), JSON.stringify({ at, pid: 1, checks, current: null, version: "0.1.0+abc" }));
  const job = (id: string, created_at: number) =>
    writeFileSync(
      join(spool, "jobs", `${id}.json`),
      JSON.stringify({ id, source: { kind: "npm", name: "left-pad", version: "1.3.0" }, commands: ["true"], network: "fetch", limits: { time_s: 60, memory_mb: 256, cpus: 1, disk_mb: 256 }, created_at }),
    );
  let r = await check!.run();
  assert.equal(r.status, "down");
  assert.match(r.details, /no heartbeat at all: worker not running; 0 queued/);
  beat(now - 10_000);
  r = await check!.run();
  assert.equal(r.status, "up");
  assert.match(r.details, /^worker alive, last heartbeat 10s ago, idle; 0 queued; worker 0\.1\.0\+abc$/);
  job("aaaaaaaaaaaa", now - 7 * MIN);
  job("bbbbbbbbbbbb", now - 1 * MIN);
  beat(now - 8 * MIN);
  r = await check!.run();
  assert.equal(r.status, "down");
  assert.match(r.details, /no heartbeat for 8 min: worker not running; 2 queued, oldest 7m/);
  assert.match(r.details, /journalctl -u mormo-research\.service/);
  beat(now, { cgroup: { ok: false, detail: "no delegated cgroup" } });
  r = await check!.run();
  assert.equal(r.status, "degraded");
  assert.match(r.details, /setup checks fail so it runs nothing \(cgroup: no delegated cgroup\)/);
  // Alive, ready and idle with a job waiting minutes: it isn't picking jobs up.
  beat(now);
  assert.equal((await check!.run()).status, "degraded");
  assert.equal(researchStatus({ ...research.runner(), oldest_queued: { id: "bbbbbbbbbbbb", created_at: now - 30_000, age_s: 30 } }).status, "up");
});
