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

/** An agent whose model calls alert_ack once with `input`, then ends the turn. */
function agentAcking(input: Record<string, unknown>) {
  process.env.ANTHROPIC_API_KEY ??= "test-key";
  const home = mkdtempSync(join(tmpdir(), "mormo-ack-"));
  const db = openDb(home);
  const cfg = {
    home, model: "claude-sonnet-5-5", advisor_model: "", timezone: "America/New_York", effort: "medium", speed: "standard",
    session: { idle_hours: 6, max_messages: 400, rollover_tokens: 150_000 }, pages: { base_url: "https://mormo.example" },
  } as unknown as Config;
  const acked: (number | undefined)[] = [];
  const alerts = { ack: (id?: number) => (acked.push(id), id ? [id] : [3, 4]) };
  const ctx = { cfg, db, alerts, mail: new Map(), calendars: new Map(), sendToOwner: async () => {}, now: () => Date.now() } as unknown as ToolCtx;
  const agent = new Agent(ctx, "test system", TOOLS);
  const results: unknown[] = [];
  let step = 0;
  (agent as unknown as { client: unknown }).client = {
    beta: {
      messages: {
        create: async (p: { messages: { content: unknown }[] }) => {
          const usage = { input_tokens: 1, output_tokens: 1 };
          if (step++ % 2 === 0) return { stop_reason: "tool_use", model: cfg.model, usage, content: [{ type: "tool_use", id: `t${step}`, name: "alert_ack", input }] };
          results.push(p.messages.at(-1)!.content);
          return { stop_reason: "end_turn", model: cfg.model, usage, content: [{ type: "text", text: "ok" }] };
        },
      },
    },
  };
  return { agent, db, acked, results };
}

test("alert_ack runs straight away in an owner turn, for one alert and for all", async () => {
  for (const [input, want] of [[{ id: 12 }, [12]], [{}, [3, 4]]] as const) {
    const { agent, db, acked, results } = agentAcking(input);
    const r = await agent.ownerTurn("ack, that was me");
    assert.deepEqual(r.notices, [], "no approval request");
    assert.deepEqual(acked, ["id" in input ? input.id : undefined]);
    assert.match(JSON.stringify(results[0]), new RegExp(`acked.*${want.join(",")}`));
    assert.equal((db.prepare("SELECT COUNT(*) n FROM pending_actions").get() as { n: number }).n, 0);
  }
});

test("alert_ack is refused outside owner turns, so injected events and tasks can't silence alerts", async () => {
  const { agent, acked, results } = agentAcking({});
  await agent.eventTurn("Mormo sent alert #12 (critical, wallets): owner added to mysafe.eth");
  await agent.isolatedTurn("check the inbox");
  assert.deepEqual(acked, []);
  assert.equal(results.length, 2);
  for (const r of results) assert.match(JSON.stringify(r), /only be used when the owner asks/);
});

test("the other wallet and alert tools still ask", () => {
  const byName = (n: string) => TOOLS.find((t) => t.name === n)!;
  const ack = byName("alert_ack");
  assert.ok(ack.ownerOnly && !ack.confirm);
  for (const n of ["wallet_remove", "wallet_expect"]) assert.ok(byName(n).confirm && !byName(n).autoApproveWhenNoPrivateData && !byName(n).needsApproval, n);
});
