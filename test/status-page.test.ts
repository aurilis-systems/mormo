import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, kvSet } from "../src/db.js";
import type { FleetTargetConfig } from "../src/config.js";
import { Fleet, type FleetCheck } from "../src/fleet.js";
import { SelfEdit } from "../src/selfedit.js";
import { collect, removeStatusPage, render, writeStatusPage } from "../src/status-page.js";
import { BOT_SCHEMA } from "../src/bot/bot.js";
import { PORTAL_SCHEMA } from "../src/portal.js";
import { jobs } from "../src/live.js";

const MIN = 60_000;
const EMAIL = "jane.doe@example.com";
const WALLET = "0x52908400098527886E0F7030069857D2E4169EE7";
const MONEY = "$1,234.56";
const SECRETS = [EMAIL, WALLET, MONEY, "1234.56"];

function fixture(now: number) {
  const dir = mkdtempSync(join(tmpdir(), "jobs-"));
  for (const d of ["queue", "approved", "results", "shipped"]) mkdirSync(join(dir, d));
  const db = openDb(mkdtempSync(join(tmpdir(), "status-")));
  const se = new SelfEdit(db, dir);
  const job = (id: number, extra: Record<string, unknown> = {}) =>
    kvSet(db, `selfedit.job.${id}`, JSON.stringify({ title: `Mail ${EMAIL} about ${MONEY}`, request: `Send ${MONEY} to ${WALLET}`, queued_at: now - 20 * MIN, ...extra }));
  const result = (id: number, r: Record<string, unknown>) => {
    mkdirSync(join(dir, "results", String(id)), { recursive: true });
    writeFileSync(join(dir, "results", String(id), "result.json"), JSON.stringify({ summary: `Paid ${MONEY} from ${WALLET}; told ${EMAIL}`, cost_usd: 1234.56, ...r }));
    writeFileSync(join(dir, "results", String(id), "test.log"), `error: ${EMAIL} ${WALLET}`);
  };
  // 1-20 shipped long ago; 21 failed; 22 ready; 23 approved (shipping); 24 building; 25 queued.
  for (let i = 1; i <= 20; i++) {
    job(i, { queued_at: now - (100 - i) * 60 * MIN });
    result(i, { status: "ready", finished_at: now - (100 - i) * 60 * MIN + 10 * MIN });
    writeFileSync(join(dir, "shipped", `${i}.json`), JSON.stringify({ id: String(i), status: "shipped", detail: `deployed for ${EMAIL}`, at: Math.floor((now - (100 - i) * 60 * MIN + 12 * MIN) / 1000) }));
  }
  job(21);
  result(21, { status: "failed", finished_at: now - 5 * MIN });
  job(22);
  result(22, { status: "ready", finished_at: now - 3 * MIN });
  job(23);
  result(23, { status: "ready", finished_at: now - 3 * MIN });
  writeFileSync(join(dir, "approved", "23.json"), "{}");
  job(24);
  result(24, { status: "building", started_at: now - 15 * MIN });
  job(25, { queued_at: now - 2 * MIN });
  writeFileSync(join(dir, "queue", "25.json"), "{}");

  const target = (name: string) => ({ name, kind: "https", alert: false, covered_by: [], label: `${name} for ${EMAIL}`, url: "https://x.example/", cert_warn_days: 14 }) as unknown as FleetTargetConfig;
  const checks: FleetCheck[] = ["ganymede", "eth", "anthropic-api"].map((n) => ({ target: target(n), label: n, run: async () => ({ status: "up", latency_ms: 1, details: "" }) }));
  const fleet = new Fleet(db, undefined, checks, { intervalMin: 5, retainDays: 90, tz: "UTC", bootAt: () => 0 });
  fleet.record("ganymede", now - 60 * MIN, { status: "up", latency_ms: 5, details: `balance ${MONEY} at ${WALLET}` });
  fleet.record("eth", now - 60 * MIN, { status: "up", latency_ms: 5, details: "ok" });
  fleet.record("eth", now - 30 * MIN, { status: "down", latency_ms: null, details: `error from ${EMAIL}` });
  // The api health target (#27): its details carry API error text, which must stay off the page.
  fleet.record("anthropic-api", now - 10 * MIN, { status: "degraded", latency_ms: null, details: `credit balance too low; billing ${EMAIL}` });
  kvSet(db, "agent.mode", JSON.stringify({ mode: "smart", set_at: now }));
  return { db, se, dir, fleet };
}

test("status page: only allowlisted fields, running builds first, then the last 15", () => {
  const now = 1_800_000_000_000;
  const { db, se, dir, fleet } = fixture(now);
  const d = collect(db, se, dir, fleet, now);
  assert.deepEqual(d.builds.map((b) => [b.id, b.state]).slice(0, 3), [[25, "queued"], [24, "building"], [23, "shipping"]]);
  assert.deepEqual(d.builds.slice(3, 6).map((b) => [b.id, b.state]), [[22, "ready"], [21, "failed"], [20, "shipped"]]);
  assert.equal(d.builds.length, 18);
  assert.equal(d.builds.find((b) => b.id === 25)!.elapsed_ms, 2 * MIN);
  assert.equal(d.builds.find((b) => b.id === 20)!.elapsed_ms, 12 * MIN);
  assert.deepEqual(d.envs, [
    { name: "ganymede", status: "up", uptime_pct: 100 },
    { name: "eth", status: "down", uptime_pct: 50 },
    { name: "anthropic-api", status: "degraded", uptime_pct: 100 },
  ]);

  // Every value in the data is one of the allowlisted fields; nothing else rides along.
  for (const b of d.builds) assert.deepEqual(Object.keys(b).sort(), ["elapsed_ms", "id", "state"]);
  for (const e of d.envs) assert.deepEqual(Object.keys(e).sort(), ["name", "status", "uptime_pct"]);
  assert.deepEqual(Object.keys(d).sort(), ["at", "builds", "envs", "mode"]);

  const html = render(d);
  for (const s of SECRETS) assert.ok(!html.includes(s), `page leaks ${s}`);
  assert.ok(!/@|0x[0-9a-f]{6,}|\$\d/i.test(html.replace(/@media/g, "")));
  assert.match(html, /Mode: smart\./);
  assert.match(html, /<td>#24<\/td><td>Code change<\/td><td class="building">building<\/td><td>20m<\/td>/);
  assert.match(html, /<meta http-equiv="refresh" content="30">/);
  assert.ok(!/<script/i.test(html));
  assert.ok(!html.includes("credit balance"));
});

test("status page: nothing from the trading bot, the portal or the ops page reaches it", () => {
  const now = 1_800_000_000_000;
  const { db, se, dir, fleet } = fixture(now);
  const before = render(collect(db, se, dir, fleet, now));
  // A running bot with a wallet, balances, a trade and a withdrawal change, and bort signed in.
  db.exec(BOT_SCHEMA);
  db.exec(PORTAL_SCHEMA);
  const BOT = "0x1111111111111111111111111111111111111111";
  const WITHDRAW = "0x2222222222222222222222222222222222222222";
  kvSet(db, "bot.address", BOT);
  kvSet(db, "bot.withdraw_address", WITHDRAW);
  kvSet(db, "bot.withdraw_change", JSON.stringify({ id: "c1", address: WALLET, at: now }));
  kvSet(db, "bot.state", JSON.stringify({ running: true, equity_usd: 1234.56 }));
  db.prepare("INSERT INTO bot_runs(started_at, ends_at, start_equity_usd, start_price) VALUES(?, ?, ?, ?)").run(now - 60 * MIN, now + 60 * MIN, 1234.56, 3456.78);
  db.prepare("INSERT INTO bot_trades(run_id, side, reason, sell_amount, min_buy, status, pnl_usd, placed_at, tx_hash) VALUES(1, 'buy', 'ema cross', '1000', '0.29', 'filled', 42.5, ?, ?)").run(now - 5 * MIN, `0x${"ab".repeat(32)}`);
  db.prepare("INSERT INTO portal_sessions(hash, user, created_at, expires_at) VALUES('h', 'bort', ?, ?)").run(now, now + 60 * MIN);
  db.prepare("INSERT INTO portal_audit(at, user, action, outcome) VALUES(?, 'bort', 'start bot', 'ok')").run(now);
  jobs.define("voice", "Voice transcription");
  jobs.start("voice");

  const d = collect(db, se, dir, fleet, now);
  assert.deepEqual(Object.keys(d).sort(), ["at", "builds", "envs", "mode"]);
  const html = render(d);
  assert.equal(html, before);
  for (const s of [BOT, WITHDRAW, "bort", "3456.78", "42.5", "ema cross", "Voice", "abab"]) assert.ok(!html.toLowerCase().includes(s.toLowerCase()), `page leaks ${s}`);
  jobs.done("voice");
});

test("status page: written into the public site; removed when disabled, but only if it's ours", () => {
  const sites = mkdtempSync(join(tmpdir(), "sites-"));
  for (const d of [".staging", "public"]) mkdirSync(join(sites, d));
  const now = 1_800_000_000_000;
  const { db, se, dir, fleet } = fixture(now);
  writeStatusPage(sites, render(collect(db, se, dir, fleet, now)));
  const f = join(sites, "public", "status", "index.html");
  assert.match(readFileSync(f, "utf8"), /Mormo status/);
  removeStatusPage(sites);
  assert.ok(!existsSync(f));

  // Mormo runs with umask 077; the page must still come out readable by Caddy, laid out like any
  // site that went public (a directory with index.html, 0750/0640), with nothing left in staging.
  const prev = process.umask(0o077);
  try {
    writeStatusPage(sites, render(collect(db, se, dir, fleet, now)));
    writeStatusPage(sites, render(collect(db, se, dir, fleet, now + MIN)));
  } finally {
    process.umask(prev);
  }
  assert.deepEqual(readdirSync(join(sites, "public", "status")), ["index.html"]);
  assert.equal(statSync(join(sites, "public", "status")).mode & 0o777, 0o750);
  assert.equal(statSync(f).mode & 0o777, 0o640);
  assert.deepEqual(readdirSync(join(sites, ".staging")), []);
  // Served under a CSP of same-origin plus inline styles: no scripts, nothing fetched from elsewhere.
  const page = readFileSync(f, "utf8");
  assert.ok(!/<script|<link|<img|<iframe|src=|href=|url\(|@import/i.test(page));
  removeStatusPage(sites);
  assert.ok(!existsSync(f));

  // A site the owner published as "status" isn't touched.
  mkdirSync(join(sites, "public", "status"));
  writeFileSync(f, "<p>mine</p>");
  removeStatusPage(sites);
  assert.ok(existsSync(f));
});
