import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { openDb, type DB } from "../src/db.js";
import { anthropicPaymentFailed, ApiHealth, catchUp, classifyApiError, LIMITS } from "../src/apihealth.js";
import { buildChecks } from "../src/fleet.js";
import type { Config, FleetTargetConfig } from "../src/config.js";
import { Scheduler } from "../src/proactive/scheduler.js";
import { TASK_TOOLS } from "../src/tools/tasks.js";
import type { ToolCtx } from "../src/tools/types.js";

process.env.ANTHROPIC_API_KEY ||= "test-key";
const TZ = "America/New_York";
const MIN = 60_000;
const H = 60 * MIN;

const apiError = (status: number, message: string) => Anthropic.APIError.generate(status, { type: "error", error: { type: "x", message } }, undefined, new Headers());
const BILLING = apiError(400, "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.");

/** An ApiHealth whose probe is a faked client: it fails with `fail` until that's cleared. */
function setup(fail: { e: unknown } = { e: BILLING }) {
  const db = openDb(mkdtempSync(join(tmpdir(), "mormo-api-")));
  const sent: string[] = [];
  let t = Date.UTC(2026, 10, 24, 18, 50);
  const client = {
    messages: {
      create: async () => {
        if (fail.e) throw fail.e;
        return { content: [] };
      },
    },
  };
  const recovered: unknown[] = [];
  const api = new ApiHealth({ db, tz: TZ, send: async (s) => void sent.push(s), probe: async () => void (await client.messages.create()), onRecovered: (o) => void recovered.push(o), now: () => t });
  return { db, api, sent, fail, recovered, at: () => t, advance: (ms: number) => (t += ms) };
}

test("api errors: billing, auth, rate limit and overload are told apart; other errors aren't API failures", () => {
  assert.equal(classifyApiError(BILLING), "billing");
  assert.equal(classifyApiError(apiError(400, "You have reached your specified API usage limits.")), "billing");
  assert.equal(classifyApiError(apiError(401, "invalid x-api-key")), "auth");
  assert.equal(classifyApiError(apiError(403, "forbidden")), "auth");
  assert.equal(classifyApiError(apiError(429, "rate limited")), "rate_limit");
  assert.equal(classifyApiError(apiError(529, "Overloaded")), "overloaded");
  assert.equal(classifyApiError(apiError(500, "internal")), "overloaded");
  assert.equal(classifyApiError(new Anthropic.APIConnectionError({ message: "ECONNRESET" })), "overloaded");
  assert.equal(classifyApiError(apiError(400, "prompt is too long")), undefined);
  assert.equal(classifyApiError(new Error("tool broke")), undefined);
});

test("billing: one alert after 2 failed calls, not repeated within 2h; state keeps the class, not the text", async () => {
  const { api, sent, advance } = setup();
  assert.equal(await api.failure(BILLING), true);
  assert.deepEqual(sent, [], "one failure isn't enough");
  assert.equal(await api.failure(new Error("unrelated")), false);
  await api.failure(BILLING);
  assert.deepEqual(sent, ["mormo can't reach anthropic (credit/billing). update payment at console.anthropic.com. i'll resume on my own."]);
  for (let i = 0; i < 10; i++) {
    advance(10 * MIN);
    await api.failure(BILLING);
  }
  assert.equal(sent.length, 1, "no repeat within 2h");
  advance(25 * MIN);
  await api.failure(BILLING);
  assert.equal(sent.length, 2, "again after 2h");
  const s = api.state()!;
  assert.equal(s.class, "billing");
  assert.doesNotMatch(JSON.stringify(s), /credit balance/);
  assert.equal(api.fleetStatus().status, "down");
  assert.doesNotMatch(api.fleetStatus().details, /credit balance/);
});

test("billing: one failure persisting 5 minutes is enough", async () => {
  const { api, sent, advance } = setup();
  await api.failure(BILLING);
  advance(4 * MIN);
  assert.equal(await api.check(), false); // the probe is the second call
  assert.equal(sent.length, 1);
});

test("overload and rate limits stay quiet for 15 minutes", async () => {
  const { api, sent, advance } = setup();
  await api.failure(apiError(529, "Overloaded"));
  for (let i = 0; i < 7; i++) {
    advance(2 * MIN);
    await api.failure(apiError(429, "rate limited"));
  }
  assert.deepEqual(sent, []);
  assert.equal(api.fleetStatus().status, "degraded");
  advance(2 * MIN);
  await api.failure(apiError(529, "Overloaded"));
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /can't reach anthropic \(anthropic overloaded or unreachable\)/);
});

test("queue: messages kept while down, acked at most hourly, replayed in order on recovery with the outage window", async () => {
  const { db, api, sent, fail, recovered, advance } = setup();
  await api.failure(BILLING);
  await api.failure(BILLING);
  sent.length = 0;
  await api.enqueue("first", []);
  advance(MIN);
  await api.enqueue("second (voice)", [{ type: "text", text: "[voice note transcript]\npick up milk" }]);
  assert.deepEqual(sent, ["got it, offline for api billing, will answer when back"], "one ack");
  advance(61 * MIN);
  await api.enqueue("third", []);
  assert.equal(sent.length, 2, "another ack after an hour");
  sent.length = 0;

  // Still failing: the probe backs off.
  advance(LIMITS.probeMaxMs);
  assert.equal(await api.check(), false);
  assert.equal(await api.check(), false, "too soon to probe again");

  fail.e = undefined;
  advance(LIMITS.probeMaxMs);
  assert.equal(await api.check(), true);
  assert.equal(recovered.length, 1);
  assert.match(sent[0]!, /^mormo is back: anthropic calls work again \(down from .+ to .+\)\.$/);
  assert.equal(api.down(), false);

  sent.length = 0;
  const seen: string[] = [];
  const n = await api.replay(async (q) => {
    seen.push(q.text);
    if (q.text.startsWith("second")) assert.deepEqual(q.blocks, [{ type: "text", text: "[voice note transcript]\npick up milk" }]);
    return `re: ${q.text}`;
  });
  assert.equal(n, 3);
  assert.deepEqual(seen, ["first", "second (voice)", "third"]);
  assert.match(sent[0]!, /^back online, down from .+ to .+\.\n\nre: first$/);
  assert.deepEqual(sent.slice(1), ["re: second (voice)", "re: third"]);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM api_queue").get() as { n: number }).n, 0);
});

test("queue: replay stops and keeps the rest if the API fails again", async () => {
  const { api, sent } = setup();
  await api.enqueue("a", []);
  await api.enqueue("b", []);
  const n = await api.replay(async (q) => {
    if (q.text === "b") throw BILLING;
    return "ok";
  });
  assert.equal(n, 1);
  assert.equal(api.queued(), 1);
  assert.equal(api.down(), true);
  assert.deepEqual(sent, ["ok"]);
});

test("catch-up: missed runs under 12h late run once, older ones are skipped", () => {
  const outage = { from: 1000 * H, to: 1024 * H };
  assert.equal(catchUp(1005 * H, 1024 * H, outage), "skip");
  assert.equal(catchUp(1017 * H, 1024 * H, outage), "run");
  assert.equal(catchUp(990 * H, 1024 * H, outage), undefined, "before the outage");
  assert.equal(catchUp(1017 * H, 1024 * H, undefined), undefined);
});

async function scheduler(db: DB, api: ApiHealth, now: number) {
  const cfg = { timezone: TZ } as Config;
  const runs: string[] = [];
  const sent: string[] = [];
  const sched = new Scheduler({
    cfg,
    db,
    agent: { isolatedTurn: async (text: string) => (runs.push(text), { reply: "NOTHING", notices: [] }), recordEvent() {} } as never,
    mail: [],
    api,
    send: async (t) => void sent.push(t),
    serial: (fn) => fn(),
    onError: (where, e) => {
      throw new Error(`${where}: ${e}`);
    },
  });
  const tool = TASK_TOOLS.find((t) => t.name === "task_create")!;
  const mk = async (title: string, due: number) => {
    const { id } = (await tool.run(tool.input.parse({ title, prompt: "do the thing please", schedule: { every_minutes: 1440 } }), { db, cfg, now: () => now } as unknown as ToolCtx)) as { id: number };
    db.prepare("UPDATE tasks SET next_run = ? WHERE id = ?").run(due, id);
    return id;
  };
  return { sched, runs, sent, mk };
}

test("tasks: wait while the API is down; on recovery stale ones are skipped with a note, recent ones run once", async () => {
  const { db, api, fail, advance, at } = setup();
  const start = at();
  const { sched, runs, sent, mk } = await scheduler(db, api, start);
  const evening = await mk("Evening brief", start + 5 * H); // 19:00-ish, ~19h before recovery
  const morning = await mk("Morning brief", start + 17 * H); // ~7h before recovery
  await api.failure(BILLING);
  advance(18 * H);
  await sched.runTasks(at);
  assert.deepEqual(runs, [], "nothing runs while down");
  advance(6 * H);
  fail.e = undefined;
  assert.equal(await api.check(), true);
  await sched.runTasks(at);
  assert.equal(runs.length, 1);
  assert.match(runs[0]!, /Morning brief/);
  assert.deepEqual(sent, [`Skipped while the API was down (over 12h late): "Evening brief" (#${evening}).`]);
  const row = (id: number) => db.prepare("SELECT next_run FROM tasks WHERE id = ?").get(id) as { next_run: number };
  assert.ok(row(evening).next_run > at() && row(morning).next_run > at());
  await sched.runTasks(at);
  assert.equal(runs.length, 1, "each ran or was skipped once");
});

test("payment-failed mail from anthropic is recognised; lookalikes aren't", () => {
  assert.equal(anthropicPaymentFailed("Anthropic <billing@mail.anthropic.com>", "Your payment failed"), true);
  assert.equal(anthropicPaymentFailed("billing@anthropic.com", "Auto-reload paused: we couldn't charge your card"), true);
  assert.equal(anthropicPaymentFailed("Anthropic <billing@anthropic.com.evil.io>", "Your payment failed"), false);
  assert.equal(anthropicPaymentFailed('"billing@anthropic.com" <x@evil.io>', "Your payment failed"), false);
  assert.equal(anthropicPaymentFailed("billing@anthropic.com", "Your receipt"), false);
});

test("fleet: the anthropic api target reads ApiHealth, no extra request", async () => {
  const { api } = setup();
  const t: FleetTargetConfig = { kind: "anthropic", name: "anthropic-api", label: "anthropic api", alert: false, covered_by: [] };
  const [check] = buildChecks([t], { mormo: () => ({ started: 0, ok: true, version: "" }), anthropic: () => api.fleetStatus() });
  assert.equal((await check!.run()).status, "up");
  await api.failure(BILLING);
  assert.equal((await check!.run()).status, "degraded");
});
