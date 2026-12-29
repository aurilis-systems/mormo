import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { Agent } from "../src/agent/agent.js";
import { Actions, alreadyText, parseReply, stateText } from "../src/agent/actions.js";
import { TOOLS } from "../src/tools/index.js";
import type { Config } from "../src/config.js";
import type { ToolCtx } from "../src/tools/types.js";

// Either channel can answer an approval (a typed code on Signal, a passkey in the app), and the
// batch remembers which did and when, so a late code is told "already approved at <time> via
// <channel>" instead of "doesn't match".

function setup() {
  process.env.ANTHROPIC_API_KEY ??= "test-key";
  const db = openDb(mkdtempSync(join(tmpdir(), "mormo-chan-")));
  const cfg = {
    home: "/tmp", model: "claude-sonnet-5-5", advisor_model: "", timezone: "UTC", effort: "medium", speed: "standard",
    session: { idle_hours: 6, max_messages: 400, rollover_tokens: 150_000 }, pages: { base_url: "https://mormo.example" },
  } as unknown as Config;
  const sent: string[] = [];
  const mail = new Map([["work", { name: "work", send: async (m: { subject: string }) => (sent.push(m.subject), "sent-1") }]]);
  let now = Date.UTC(2026, 11, 29, 20, 40);
  const ctx = { cfg, db, pages: {}, mail, calendars: new Map(), sendToOwner: async () => {}, now: () => now } as unknown as ToolCtx;
  const agent = new Agent(ctx, "test system", TOOLS);
  // Turn off the follow-up turn: these tests are about the answer, not what the model says next.
  (agent as unknown as { create: () => Promise<unknown> }).create = async () => ({
    id: "m", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 },
  });
  const batch = (n: number) => {
    let code: string | undefined;
    for (let i = 1; i <= n; i++) code = agent.actions.create("mail_send", { account: "work", to: [`p${i}@example.com`], subject: `S${i}`, body: "hi" }, `Send email ${i}`, now, { batch: code });
    return code!;
  };
  const audits = (kind: string) => (db.prepare("SELECT detail FROM audit WHERE kind = ?").all(kind) as { detail: string }[]).map((r) => JSON.parse(r.detail) as Record<string, unknown>);
  return { db, agent, sent, batch, audits, clock: () => now, advance: (ms: number) => (now += ms) };
}

test("approvals: the Signal code path still works, and is recorded as Signal's", async () => {
  const s = setup();
  const code = s.batch(2);
  const reply = parseReply(`ok ${code.toLowerCase()}`, [code], s.agent.actions.closedCodes(s.clock()));
  assert.deepEqual(reply, { verdict: "approve", code });
  s.advance(4 * 60_000); // answered at 20:44
  await s.agent.approveAndContinue(code, undefined, "signal");
  assert.deepEqual(s.sent, ["S1", "S2"]);
  const st = s.agent.actions.state(code, s.clock())!;
  assert.equal(st.state, "approved");
  assert.equal(st.via, "signal");
  assert.equal(stateText(st, "UTC"), "approved at 2026-12-29 20:44 UTC via Signal");
  assert.deepEqual(s.audits("approval.approved").map((d) => [d.via, d.items]), [["signal", [1, 2]]], "audit-logged with its channel");
  assert.ok(s.audits("action.done").every((d) => d.via === "signal"));
});

test("approvals: a code for a batch already answered says how and when, not \"doesn't match\"", async () => {
  const s = setup();
  const code = s.batch(1);
  s.advance(4 * 60_000);
  await s.agent.approveAndContinue(code, undefined, "app");
  s.advance(9 * 60_000); // 20:53: the owner types the code again on Signal
  const open = s.agent.actions.pending(s.clock()).map((a) => a.code);
  const closed = s.agent.actions.closedCodes(s.clock());
  assert.deepEqual(open, []);
  assert.ok(closed.includes(code));
  for (const text of [`ok ${code.toLowerCase()}`, code, `yes ${code} thanks`, `no ${code}`]) assert.deepEqual(parseReply(text, open, closed), { verdict: "closed", code }, text);
  assert.equal(s.agent.handled(code), `${code} was already approved at 2026-12-29 20:44 UTC via app; nothing more was done.`);
  // A second answer reaching the agent anyway (the other channel lost the race) runs nothing and says the same.
  assert.equal(await s.agent.executeApproved(code, undefined, "signal"), s.agent.handled(code));
  assert.match(s.agent.decline(code, "signal"), /already approved at 2026-12-29 20:44 UTC via app/);
  assert.deepEqual(s.sent, ["S1"], "ran once");
  // A question about it, or a code nobody ever had, is not an answer.
  assert.equal(parseReply(`what was ${code} about?`, open, closed), undefined);
  assert.deepEqual(parseReply("ok K7R4", open, closed), { verdict: "mismatch" });
});

test("approvals: partial approve and deny record their channel; the state says which items ran", async () => {
  const s = setup();
  const code = s.batch(3);
  await s.agent.executeApproved(code, { except: [2] }, "app");
  const st = s.agent.actions.state(code, s.clock())!;
  assert.deepEqual(st.items.map((a) => a.status), ["done", "declined", "done"]);
  assert.match(stateText(st, "UTC"), /^approved 2 of 3 at .* via app$/);
  assert.deepEqual(s.audits("approval.approved").map((d) => [d.via, d.items, d.skipped]), [["app", [1, 3], [2]]]);

  const no = s.batch(2);
  assert.equal(s.agent.decline(no, "app"), `Cancelled all 2 (${no}).`);
  const d = s.agent.actions.state(no, s.clock())!;
  assert.equal(d.state, "denied");
  assert.match(alreadyText(d, "UTC"), new RegExp(`^${no} was already denied at .* via app; nothing more was done\\.$`));
  assert.deepEqual(s.audits("approval.denied").map((x) => x.via), ["app"]);
});

test("approvals: an expired batch says it expired, and when", async () => {
  const s = setup();
  const code = s.batch(1);
  s.advance(31 * 60_000);
  const st = s.agent.actions.state(code, s.clock())!;
  assert.equal(st.state, "expired");
  assert.equal(stateText(st, "UTC"), "expired at 2026-12-29 21:10 UTC");
  assert.ok(s.agent.actions.closedCodes(s.clock()).includes(code));
  assert.equal(s.agent.handled(code), `${code} already expired at 2026-12-29 21:10 UTC, unanswered; nothing in it ran. Ask again if you still want it.`);
  assert.equal(await s.agent.executeApproved(code, undefined, "signal"), s.agent.handled(code));
  assert.deepEqual(s.sent, []);
  // Long-closed codes drop out of the "already" check after a week; they're just mismatches then.
  s.advance(8 * 86400_000);
  assert.ok(!s.agent.actions.closedCodes(s.clock()).includes(code));
});

test("approvals: state by batch number, and rows from before answers were timed", () => {
  const s = setup();
  const code = s.batch(1);
  const a = new Actions(s.db);
  const batch = a.pending(s.clock())[0]!.batch;
  assert.equal(a.state(batch, s.clock())!.code, code);
  // An answer from before resolved_at existed: no time or channel, still "approved".
  s.db.prepare("UPDATE pending_actions SET status = 'done' WHERE batch_code = ?").run(code);
  assert.equal(stateText(a.state(code, s.clock())!, "UTC"), "approved");
  assert.equal(a.state("ZZZ9", s.clock()), undefined);
});
