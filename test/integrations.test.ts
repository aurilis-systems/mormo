import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "../src/agent/agent.js";
import type { Config } from "../src/config.js";
import { kvSet, openDb } from "../src/db.js";
import { Passkeys } from "../src/bot/passkey.js";
import { Portal } from "../src/portal.js";
import { availableTools } from "../src/tools/available.js";
import { TOOLS } from "../src/tools/index.js";
import type { ToolCtx } from "../src/tools/types.js";
import { costOf } from "../src/usage.js";
import { botWanted } from "../src/wire/bot.js";

const home = () => mkdtempSync(join(tmpdir(), "mormo-overhaul-"));

function agentWith(over: Partial<ToolCtx> = {}) {
  process.env.ANTHROPIC_API_KEY ??= "test-key";
  const dir = home();
  const db = openDb(dir);
  const cfg = {
    home: dir, model: "claude-sonnet-5-5", advisor_model: "", timezone: "UTC", effort: "medium", speed: "standard",
    session: { idle_hours: 6, max_messages: 400, rollover_tokens: 150_000 }, pages: { base_url: "https://mormo.example" },
  } as unknown as Config;
  const ctx = { cfg, db, mail: new Map(), calendars: new Map(), sendToOwner: async () => {}, now: () => Date.now(), turnKind: "owner", ...over } as unknown as ToolCtx;
  const agent = new Agent(ctx, "test system", TOOLS, { onlyAvailable: true });
  type Req = { system: { text: string; cache_control?: unknown }[]; tools: { name: string }[]; cache_control: unknown; messages: unknown[] };
  const requests: Req[] = [];
  (agent as unknown as { client: unknown }).client = {
    beta: { messages: { create: async (p: Req) => (requests.push(structuredClone(p)), { stop_reason: "end_turn", content: [{ type: "text", text: "ok" }], model: cfg.model, usage: { input_tokens: 1, output_tokens: 1 } }) } },
  };
  return { agent, ctx, requests };
}

test("the shared prefix is cached for an hour, the conversation for five minutes", async () => {
  const { agent, requests } = agentWith();
  await agent.ownerTurn("hi");
  await agent.isolatedTurn("task");
  const [own, task] = requests;
  assert.deepEqual(own!.system[0]!.cache_control, { type: "ephemeral", ttl: "1h" });
  assert.deepEqual(own!.cache_control, { type: "ephemeral" });
  assert.deepEqual([own!.system, own!.tools], [task!.system, task!.tools], "tasks share the conversation's prefix");
});

test("1-hour cache writes are billed at 2x input, the rest at 1.25x", () => {
  const u = { cache_creation_input_tokens: 1_000_000, cache_creation: { ephemeral_1h_input_tokens: 400_000 } };
  assert.ok(Math.abs(costOf("claude-sonnet-5-5", u) - (0.4 * 4 + 0.6 * 2.5)) < 1e-9);
  assert.ok(Math.abs(costOf("claude-sonnet-5-5", { cache_creation_input_tokens: 1_000_000 }) - 2.5) < 1e-9);
});

test("tools for integrations that aren't set up aren't sent, and the prompt names them", async () => {
  const { agent, ctx, requests } = agentWith();
  await agent.ownerTurn("hi");
  const names = (i: number) => requests[i]!.tools.map((t) => t.name);
  for (const n of ["bot_status", "magnet_fetch", "portfolio_query", "coinbase_balances", "hotel_book"]) assert.ok(!names(0).includes(n), n);
  for (const n of ["reminder_create", "note_save", "task_create", "web_search"]) assert.ok(names(0).includes(n), n);
  assert.match(requests[0]!.system[0]!.text, /Not set up on this install[\s\S]*trading bot/);

  // Set up while running: there from the next message, and the conversation carries on.
  (ctx as { magnets?: unknown }).magnets = {};
  await agent.ownerTurn("again");
  assert.ok(names(1).includes("magnet_fetch"));
  assert.doesNotMatch(requests[1]!.system[0]!.text, /torrent fetch/);
  assert.ok(JSON.stringify(requests[1]!.messages).includes("hi"));
});

test("without the option every tool is sent, whatever is set up", async () => {
  const { ctx } = agentWith();
  const agent = new Agent(ctx, "test system", TOOLS);
  const { tools } = (agent as unknown as { run(): { tools: { name: string }[] } }).run();
  for (const t of TOOLS) assert.ok(tools.some((x) => x.name === t.name), t.name);
});

test("an install with everything set up gets every tool and no note", () => {
  const all = new Proxy({}, { get: () => ({ configured: true, available: true, ready: true, chat: {} }) }) as ToolCtx;
  assert.deepEqual(availableTools(TOOLS, all), { tools: TOOLS, missing: [] });
});

test("the trading bot is off by default, but a wallet that exists keeps it on", () => {
  const db = openDb(home());
  const cfg = (enabled: boolean) => ({ bot: { enabled } }) as unknown as Config;
  assert.equal(botWanted(cfg(false), db), false);
  assert.equal(botWanted(cfg(true), db), true);
  kvSet(db, "bot.address", "0x0000000000000000000000000000000000000001");
  assert.equal(botWanted(cfg(false), db), true, "or its funds would have no way out");
});

test("without a bot, the portal neither grants nor shows its area", () => {
  const db = openDb(home());
  const make = (off: "bot"[]) => new Portal({ db, passkeys: new Passkeys(db, "https://mormo.example"), baseUrl: "https://mormo.example", alert: async () => {}, text: async () => {}, off });
  make([]).add("sam", "Sam", ["bot", "briefs"]);
  const p = make(["bot"]);
  assert.deepEqual(p.user("sam")!.areas, ["briefs"]);
  assert.ok(!p.nav("sam").some((n) => n.key === "bot"));
  assert.throws(() => p.add("lee", "Lee", ["bot"]), /not set up/);
});
