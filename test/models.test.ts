import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db.js";
import { goodEnough, Models, newerModel, pricesFrom, summary, type Suite, type Trial } from "../src/models.js";
import { costOf, knownRates } from "../src/usage.js";

// New Claude models (src/models.ts): found, tried beside the one in use, and never switched to unasked.

function config(settings: Record<string, string>) {
  const home = mkdtempSync(join(tmpdir(), "models-cfg-"));
  const file = join(home, "config.toml");
  writeFileSync(file, `${Object.entries(settings).map(([k, v]) => `${k} = "${v}"\n`).join("")}advisor_model = "claude-opus-5-6"\nfast_model = "claude-opus-5-5"\n[channel]\nkind = "console"\n`);
  const old = [process.env.MORMO_HOME, process.env.MORMO_CONFIG];
  process.env.MORMO_HOME = home;
  process.env.MORMO_CONFIG = file;
  try {
    return loadConfig();
  } finally {
    for (const [i, k] of ["MORMO_HOME", "MORMO_CONFIG"].entries()) old[i] === undefined ? delete process.env[k] : (process.env[k] = old[i]);
  }
}

const DAY = 24 * 3600_000;
const row = (name: string, ...n: string[]) => `| ${name} | ${n.map((x) => `$${x} / MTok`).join(" | ")} |`;
const PAGE = ["| Model | Base Input |", row("Claude Sonnet 5.70", "9", "9", "9", "9", "9"), row("Claude Sonnet 5.7", "3", "3.75", "6", "0.15", "15"), "| Claude Sonnet 5.6 | $2 / MTok | $2.50 / MTok | $4 / MTok | $0.10 / MTok<sup>2</sup> | $10 / MTok |"].join("\n");
const settle = () => new Promise((r) => setTimeout(r, 20));

function setup(list: string[], suite: (env: Record<string, string>) => Promise<Suite>) {
  const db = openDb(mkdtempSync(join(tmpdir(), "models-")));
  const cfg = config({ model: "claude-sonnet-5-6", triage_model: "claude-sonnet-5-6" });
  const told: Trial[] = [];
  const clock = { now: Date.UTC(2027, 0, 5), awake: true };
  const make = (c = cfg) => new Models({ cfg: c, db, list: async () => list, suite, tell: async (t) => void told.push(t), get: (async () => new Response(PAGE)) as unknown as typeof fetch, now: () => clock.now, awake: () => clock.awake });
  return { db, cfg, told, clock, make };
}

test("models: a price is read only from a page that still agrees with prices we know", () => {
  const known = knownRates("claude-sonnet-5-6")!;
  assert.deepEqual(pricesFrom(PAGE, "claude-sonnet-5-7", [["claude-sonnet-5-6", known]]), { input: 3, output: 15, cacheWrite: 3.75, cacheWrite1h: 6, cacheRead: 0.15 });
  assert.equal(pricesFrom(PAGE.replace("$2 /", "$10 /"), "claude-sonnet-5-7", [["claude-sonnet-5-6", known]]), undefined, "its columns may have moved");
  assert.equal(pricesFrom(PAGE, "claude-sonnet-5-8", [["claude-sonnet-5-6", known]]), undefined);
  assert.equal(costOf("claude-haiku-9-9", { input_tokens: 1e6 }), 0.1, "one with no price counts as its family's, not as Opus");
});

test("models: a new one is tried once, beside the one in use, while the owner is up", async () => {
  const asked: Record<string, string>[] = [];
  const s = setup(["claude-sonnet-5-6", "claude-sonnet-5-7", "claude-opus-5-6", "claude-opus-5-5", "claude-fable-9-1", "claude-sonnet-6-0-preview"], async (env) => {
    asked.push(env);
    return env.MORMO_EVAL_MODEL === "claude-sonnet-5-7" ? { passed: 34, ran: 34, failed: [], usd: 1.6 } : { passed: 33, ran: 34, failed: ["x"], usd: 1.1 };
  });
  const m = s.make();
  await m.tick();
  s.clock.awake = false;
  await m.tick();
  assert.equal(asked.length, 0);
  s.clock.awake = true;
  await m.tick();
  await settle();
  assert.deepEqual(asked.map((e) => e.MORMO_EVAL_MODEL), ["claude-sonnet-5-6", "claude-sonnet-5-7"]);
  assert.equal(JSON.parse(asked[1]!.MORMO_EVAL_RATES!)["claude-sonnet-5-7"].output, 15);
  assert.deepEqual([s.told.length, goodEnough(s.told[0]!), s.cfg.model], [1, true, "claude-sonnet-5-6"], "offered, not switched");
  assert.match(summary(s.told[0]!), /passed 34 of 34 .* Claude Sonnet 5\.6 passed 33\. The same tests cost \$1\.60, against \$1\.10\./);
  for (let i = 0; i < 5; i++) {
    s.clock.now += DAY;
    await m.tick();
    await settle();
  }
  assert.equal(asked.length, 2, "once");
});

test("models: worse, or a suite that won't run, isn't good enough; a trial that keeps being killed is given up", async () => {
  const t = (after?: Suite): Trial => ({ family: "opus", from: "claude-opus-5-6", to: "claude-opus-5-7", priced: true, before: { passed: 33, ran: 34, failed: ["a"], usd: 1 }, after });
  assert.equal(goodEnough(t({ passed: 32, ran: 34, failed: ["a", "b"], usd: 1 })), false);
  assert.match(summary(t({ passed: 32, ran: 34, failed: ["a", "b"], usd: 1 })), /New failures: b\./);
  assert.equal(goodEnough(t()), false);

  let runs = 0;
  const s = setup(["claude-opus-5-7"], async () => (runs++, Promise.reject(new Error("400 thinking"))));
  for (let i = 0; i < 8; i++) {
    await s.make().tick();
    await settle();
  }
  assert.deepEqual([runs, s.told.length, s.told[0]!.problem], [6, 1, "400 thinking"], "three tries of two, then said once");
});

test("models: a switch covers its family, lasts through a restart, goes back, and gives way to an edited config", async () => {
  const s = setup(["claude-sonnet-5-7", "claude-sonnet-5-6"], async () => ({ passed: 1, ran: 1, failed: [], usd: 0 }));
  const m = s.make();
  assert.match(m.refuse("claude-sonnet-5-7")!, /doesn't list/, "not before the API has named it");
  await m.tick();
  assert.match(m.refuse("claude-sonnet-9-9")!, /doesn't list/);
  assert.match(m.refuse("claude-sonnet-5-6")!, /already/);
  m.switchTo("claude-sonnet-5-7");
  assert.deepEqual([s.cfg.model, s.cfg.triage_model, s.cfg.advisor_model, s.cfg.fast_model], ["claude-sonnet-5-7", "claude-sonnet-5-7", "claude-opus-5-6", "claude-opus-5-5"]);
  const again = config({ model: "claude-sonnet-5-6" });
  s.make(again).switchTo("claude-sonnet-5-6");
  assert.equal(again.model, "claude-sonnet-5-6");
  s.make(again).switchTo("claude-sonnet-5-7");
  const edited = config({ model: "claude-sonnet-6-1" });
  s.make(edited);
  assert.equal(edited.model, "claude-sonnet-6-1");
  assert.deepEqual([newerModel("claude-opus-5-10", "claude-opus-5-9"), newerModel("claude-opus-6-0", "claude-sonnet-5-6")], [true, false]);
});
