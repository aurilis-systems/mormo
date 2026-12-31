import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { Agent } from "../src/agent/agent.js";
import { TOOLS } from "../src/tools/index.js";
import type { Config } from "../src/config.js";
import type { ToolCtx } from "../src/tools/types.js";

function agentWith(cfgOver: Record<string, unknown>, reply: Record<string, unknown>) {
  process.env.ANTHROPIC_API_KEY ??= "test-key";
  const home = mkdtempSync(join(tmpdir(), "mormo-advisor-"));
  const db = openDb(home);
  const cfg = {
    home, model: "claude-sonnet-5-5", advisor_model: "claude-opus-5-5", timezone: "America/New_York", effort: "medium", speed: "fast",
    session: { idle_hours: 6, max_messages: 400, rollover_tokens: 150_000 }, pages: { base_url: "https://mormo.example" }, ...cfgOver,
  } as unknown as Config;
  const ctx = { cfg, db, mail: new Map(), calendars: new Map(), sendToOwner: async () => {}, now: () => Date.now(), turnKind: "owner" } as unknown as ToolCtx;
  const agent = new Agent(ctx, "test system", TOOLS);
  const requests: Record<string, unknown>[] = [];
  (agent as unknown as { client: unknown }).client = {
    beta: { messages: { create: async (p: Record<string, unknown>) => (requests.push(p), { stop_reason: "end_turn", content: [{ type: "text", text: "ok" }], model: cfg.model, ...reply }) } },
  };
  return { agent, db, requests };
}

test("Sonnet turns carry the Opus advisor, never fast mode, and advisor calls are billed at Opus rates", async () => {
  const { agent, db, requests } = agentWith({}, {
    usage: {
      input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
      iterations: [
        { type: "message", input_tokens: 1000, output_tokens: 1000 },
        { type: "advisor_message", model: "claude-opus-5-5", input_tokens: 100_000, output_tokens: 2000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      ],
    },
  });
  await agent.ownerTurn("plan my week");
  const req = requests[0]!;
  assert.equal(req.model, "claude-sonnet-5-5");
  assert.equal(req.speed, undefined, "fast mode is Opus-only");
  assert.ok((req.betas as string[]).includes("advisor-tool-2026-03-01"));
  const tools = req.tools as { type?: string; name: string; model?: string }[];
  assert.deepEqual(tools.at(-1), { type: "advisor_20260301", name: "advisor", model: "claude-opus-5-5", max_uses: 3, caching: { type: "ephemeral", ttl: "5m" } }, "advisor last, after the cached tools");
  const rows = db.prepare("SELECT kind, model, cost FROM usage ORDER BY id").all() as { kind: string; model: string; cost: number }[];
  assert.deepEqual(rows.map((r) => [r.kind, r.model]), [["owner", "claude-sonnet-5-5"], ["advisor", "claude-opus-5-5"]]);
  assert.ok(Math.abs(rows[0]!.cost - 0.012) < 1e-9, "Sonnet: 1k in at $2 + 1k out at $10");
  assert.ok(Math.abs(rows[1]!.cost - 0.44) < 1e-9, "Opus: 100k in at $4 + 2k out at $20");
});

test("no advisor when it's off or the same model", async () => {
  for (const over of [{ advisor_model: "" }, { model: "claude-opus-5-5", advisor_model: "claude-opus-5-5" }]) {
    const { agent, requests } = agentWith(over, { usage: { input_tokens: 1, output_tokens: 1 } });
    await agent.ownerTurn("hi");
    assert.ok(!(requests[0]!.tools as { name: string }[]).some((t) => t.name === "advisor"), JSON.stringify(over));
  }
});

test("the conversation rolls over at the configured size", async () => {
  const { agent, requests } = agentWith({ session: { idle_hours: 6, max_messages: 400, rollover_tokens: 60_000 } }, {
    usage: { input_tokens: 10, cache_read_input_tokens: 70_000, output_tokens: 5 },
  });
  await agent.ownerTurn("first");
  await agent.ownerTurn("second");
  const second = requests[1]!.messages as { content: { type: string; text?: string }[] }[];
  assert.equal(second.length, 1, "fresh conversation");
  assert.ok(second[0]!.content[0]!.text!.startsWith("[New conversation."));
});

test("modes: smart and fast switch to Opus from the next message, keep the conversation, and lapse back", async () => {
  let clock = Date.UTC(2026, 10, 13, 17);
  const { agent, db, requests } = agentWith({ smart_model: "claude-opus-5-6", fast_model: "claude-opus-5-5", mode_default_hours: 24, speed: "standard" }, { usage: { input_tokens: 1, output_tokens: 1 } });
  (agent as unknown as { ctx: { now: () => number } }).ctx.now = () => clock;
  const ctx = (agent as unknown as { ctx: ToolCtx }).ctx;
  const modeSet = TOOLS.find((t) => t.name === "mode_set")!;
  assert.equal(modeSet.ownerOnly, true, "events, tasks and mail-driven turns can't change it");

  await agent.ownerTurn("hi");
  const r = (await modeSet.run({ mode: "fast" }, ctx)) as { now: string };
  assert.match(r.now, /^fast \(claude-opus-5-5, fast output\) until /);
  await agent.ownerTurn("now in fast mode");
  const fast = requests.at(-1)!;
  assert.equal(fast.model, "claude-opus-5-5");
  assert.equal(fast.speed, "fast");
  assert.ok(!(fast.tools as { name: string }[]).some((t) => t.name === "advisor"), "no advisor when already on Opus");
  const texts = JSON.stringify(fast.messages);
  assert.ok(texts.includes("hi") && texts.includes("now in fast mode"), "the conversation carried over");

  await agent.isolatedTurn("standing task");
  assert.equal(requests.at(-1)!.model, "claude-sonnet-5-5", "tasks always run standard");
  assert.equal(requests.at(-1)!.speed, undefined);

  clock += 25 * 3600_000; // past the default day
  await agent.ownerTurn("next day");
  assert.equal(requests.at(-1)!.model, "claude-sonnet-5-5", "lapsed back to standard");

  await modeSet.run({ mode: "smart", hours: 0 }, ctx);
  clock += 100 * 24 * 3600_000;
  await agent.ownerTurn("much later");
  assert.equal(requests.at(-1)!.model, "claude-opus-5-6", "hours: 0 keeps it on");
  assert.equal(requests.at(-1)!.speed, undefined, "smart isn't fast");
  // A fast model without fast output must not be asked for it: the API refuses the whole request.
  ctx.cfg.fast_model = "claude-opus-5-6";
  assert.match(((await modeSet.run({ mode: "fast" }, ctx)) as { note: string }).note, /isn't available on claude-opus-5-6/);
  await agent.ownerTurn("fast on a model without it");
  assert.equal(requests.at(-1)!.speed, undefined);
  await modeSet.run({ mode: "standard" }, ctx);
  await agent.ownerTurn("back");
  assert.equal(requests.at(-1)!.model, "claude-sonnet-5-5");
  assert.ok(db.prepare("SELECT COUNT(*) n FROM sessions").get());
});

test("gating: going public always asks; previews ask when private data is around; long or open-ended smart/fast asks", async () => {
  const byName = (n: string) => TOOLS.find((t) => t.name === n)!;
  const goPublic = byName("site_go_public"), publish = byName("site_publish"), mode = byName("mode_set");
  assert.ok(goPublic.confirm && !goPublic.autoApproveWhenNoPrivateData && !goPublic.needsApproval, "site_go_public: approval every time");
  assert.ok(publish.ownerOnly && publish.confirm && publish.autoApproveWhenNoPrivateData, "site_publish: owner turns, approval with private data");
  const ctx = { cfg: { mode_default_hours: 24, model: "claude-sonnet-5-5", smart_model: "claude-opus-5-5" } } as unknown as ToolCtx;
  const asks = (i: Record<string, unknown>) => mode.needsApproval!(i, ctx);
  assert.equal(await asks({ mode: "fast" }), false, "a day lapses on its own");
  assert.equal(await asks({ mode: "smart", hours: 3 }), false);
  assert.equal(await asks({ mode: "fast", hours: 0 }), true, "until switched back");
  assert.equal(await asks({ mode: "smart", hours: 48 }), true);
  assert.equal(await asks({ mode: "standard", hours: 0 }), false, "going cheaper never asks");
  assert.equal(await asks({}), false, "reporting the mode");
});
