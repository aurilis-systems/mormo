import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { Agent } from "../src/agent/agent.js";
import { askHash, newCode, oneOff, ownerList, parseReply } from "../src/agent/actions.js";
import { TOOLS, toolByName } from "../src/tools/index.js";
import type { Config } from "../src/config.js";
import type { ToolCtx } from "../src/tools/types.js";
import { formatTime } from "../src/time.js";

// Batched approvals: everything one turn asks for shares one code and one message, and the
// owner's answer covers all of it, part of it, or none of it.

function setup() {
  process.env.ANTHROPIC_API_KEY ??= "test-key";
  const home = mkdtempSync(join(tmpdir(), "mormo-batch-"));
  const db = openDb(home);
  const cfg = {
    home, model: "claude-sonnet-5-5", advisor_model: "", timezone: "America/New_York", effort: "medium", speed: "standard",
    session: { idle_hours: 6, max_messages: 400, rollover_tokens: 150_000 }, pages: { base_url: "https://mormo.example" },
  } as unknown as Config;
  const sent: string[] = [];
  const pages = { publish: () => "https://mormo.example/p/1" };
  const mail = new Map([["work", { name: "work", send: async (m: { subject: string }) => (sent.push(m.subject), "sent-1") }]]);
  const ctx = { cfg, db, pages, mail, calendars: new Map(), sendToOwner: async () => {}, now: () => Date.now() } as unknown as ToolCtx;
  const agent = new Agent(ctx, "test system", TOOLS);
  return { db, ctx, agent, sent };
}

const email = (to: string, subject: string) => ({ account: "work", to: [to], subject, body: `About ${subject}.` });

/** Replace the model with a script: each call returns the next reply. */
function script(agent: Agent, replies: { content: unknown[]; stop: string }[]) {
  const calls: unknown[] = [];
  (agent as unknown as { create: (h: unknown) => Promise<unknown> }).create = async (history) => {
    calls.push(structuredClone(history));
    const r = replies.shift() ?? { content: [{ type: "text", text: "ok" }], stop: "end_turn" };
    return { id: "m", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: r.content, stop_reason: r.stop, usage: { input_tokens: 1, output_tokens: 1 } };
  };
  return calls;
}

/** One owner turn in which the model queues three emails at once. */
async function threeEmails(agent: Agent) {
  script(agent, [
    {
      content: [
        { type: "tool_use", id: "a", name: "mail_send", input: email("ann@example.com", "Lunch") },
        { type: "tool_use", id: "b", name: "mail_send", input: email("bo@example.com", "Dinner") },
        { type: "tool_use", id: "c", name: "mail_send", input: email("cy@example.com", "Breakfast") },
      ],
      stop: "tool_use",
    },
    { content: [{ type: "text", text: "Three emails are waiting on your OK below." }], stop: "end_turn" },
  ]);
  const res = await agent.ownerTurn("email ann, bo and cy");
  const code = agent.actions.pending(Date.now())[0]!.code;
  return { res, code };
}

/** Event texts recorded into the conversation, newest last. */
const events = (db: ReturnType<typeof openDb>) =>
  (db.prepare("SELECT content FROM messages WHERE role = 'user' ORDER BY id").all() as { content: string }[])
    .flatMap((r) => (JSON.parse(r.content) as { type: string; text?: string }[]).map((b) => b.text ?? ""))
    .filter((t) => t.includes("[Event"));

test("batch: one turn's three approvals share one code in one numbered message", async () => {
  const { agent } = setup();
  const { res, code } = await threeEmails(agent);
  const pending = agent.actions.pending(Date.now());
  assert.equal(pending.length, 3);
  assert.ok(pending.every((p) => p.code === code), "one code for the batch");
  assert.deepEqual(pending.map((p) => p.item), [1, 2, 3]);
  assert.equal(res.notices.length, 1, "one approval message");
  const msg = res.notices[0]!;
  assert.equal(msg.split(code).length - 1, 5, "the code in the header and the four reply hints, nowhere per item");
  assert.match(msg, /Needs your OK for 3 actions \(code [A-Z0-9]{4}\)/);
  // Each item numbered with its full summary.
  assert.match(msg, /\n1\. Send email\n   From: work\n   To: ann@example\.com\n   Subject: Lunch\n\n   About Lunch\./);
  assert.match(msg, /\n2\. Send email\n   From: work\n   To: bo@example\.com/);
  assert.match(msg, /\n3\. Send email\n   From: work\n   To: cy@example\.com/);
  assert.ok(msg.includes(`"yes ${code} except 2"`));
});

test("batch: a single approval looks as it always has", async () => {
  const { agent } = setup();
  script(agent, [
    { content: [{ type: "tool_use", id: "a", name: "mail_send", input: email("ann@example.com", "Lunch") }], stop: "tool_use" },
    { content: [{ type: "text", text: "Waiting on your OK." }], stop: "end_turn" },
  ]);
  const res = await agent.ownerTurn("email ann");
  const code = agent.actions.pending(Date.now())[0]!.code;
  assert.match(res.notices[0]!, new RegExp(`^🔐 Needs your OK \\(code ${code}\\)\\nApproval batch \\d+ · waiting on you\\nSend email\\nFrom: work`));
  const at = formatTime(agent.actions.pending(Date.now())[0]!.expires_at, "America/New_York");
  assert.ok(res.notices[0]!.endsWith(`Reply "yes ${code}" to go ahead or "no ${code}" to cancel. Expires in 30 minutes, at ${at}.`));
  assert.match(at, /^\d{4}-\d\d-\d\d \d\d:\d\d UTC \(\d\d:\d\d(\[[-+]1\])? New York, local\)$/);
});

test("batch: the code approves all three, with one event listing each outcome", async () => {
  const { db, agent, sent } = setup();
  const { code } = await threeEmails(agent);
  const reply = parseReply(`yes ${code}`, [code]);
  assert.deepEqual(reply, { verdict: "approve", code });
  const prompts = script(agent, [{ content: [{ type: "text", text: "All three sent." }], stop: "end_turn" }]);
  const r = await agent.approveAndContinue(code);
  assert.equal(r.reply, "All three sent.");
  assert.deepEqual(sent, ["Lunch", "Dinner", "Breakfast"]);
  assert.equal(agent.actions.pending(Date.now()).length, 0);
  // The follow-up turn gets one event for the batch, and it never holds the code.
  const followUp = JSON.stringify(prompts[0]);
  assert.match(followUp, /answered an approval \(batch \d+, 3 actions\)/);
  assert.match(followUp, /1\. mail_send: Email from work to ann@example\.com: \\"Lunch\\": completed/);
  assert.match(followUp, /3\. mail_send: .*Breakfast.*: completed/);
  assert.ok(!followUp.includes(code), "the model never sees the code");
  assert.ok(!JSON.stringify(events(db)).includes(code));
});

test("batch: \"except 2\" approves the rest and skips 2; \"only\" picks; a bad pick does nothing", async () => {
  const { db, agent, sent } = setup();
  const { code } = await threeEmails(agent);
  // A number outside the batch, or except with only, runs nothing.
  for (const text of [`yes ${code} except 4`, `yes ${code} only 1 except 2`]) {
    const bad = parseReply(text, [code]);
    assert.ok(bad && bad.verdict === "approve");
    assert.match(await agent.executeApproved(code, bad.pick), /Nothing was done|not both/);
  }
  assert.equal(agent.actions.pending(Date.now()).length, 3);

  const reply = parseReply(`ok ${code.toLowerCase()} except 2 thanks`, [code]);
  assert.deepEqual(reply, { verdict: "approve", code, pick: { except: [2] } });
  const msg = await agent.executeApproved(code, reply.verdict === "approve" ? reply.pick : undefined);
  assert.deepEqual(sent, ["Lunch", "Breakfast"]);
  assert.match(msg, /1\. .*Lunch.*: done\n2\. .*Dinner.*: skipped\n3\. .*Breakfast.*: done/);
  assert.equal(agent.actions.pending(Date.now()).length, 0, "the skipped one is closed, not left to expire");
  const ev = events(db).at(-1)!;
  assert.match(ev, /1\. mail_send: .*Lunch.*: completed/);
  assert.match(ev, /2\. mail_send: .*Dinner.*: skipped/);
  assert.match(ev, /3\. mail_send: .*Breakfast.*: completed/);

  assert.deepEqual(parseReply(`${code} only 1 3`, [code]), { verdict: "approve", code, pick: { only: [1, 3] } });
  assert.deepEqual(parseReply(`yes ${code} only 1 and 3`, [code]), { verdict: "approve", code, pick: { only: [1, 3] } });
});

test("batch: \"no CODE\" denies the whole batch, with one event", async () => {
  const { db, agent, sent } = setup();
  const { code } = await threeEmails(agent);
  for (const text of [`no ${code}`, `deny ${code}`, `${code.toLowerCase()} no thanks`, `yes ${code} no wait`])
    assert.deepEqual(parseReply(text, [code]), { verdict: "decline", code }, text);
  assert.equal(agent.decline(code), `Cancelled all 3 (${code}).`);
  assert.deepEqual(sent, []);
  assert.equal(agent.actions.pending(Date.now()).length, 0);
  const denied = events(db).filter((e) => /declined an approval/.test(e));
  assert.equal(denied.length, 1);
  assert.match(denied[0]!, /1\. mail_send: .*: denied\n2\. mail_send: .*: denied\n3\. mail_send: .*: denied/);
  assert.match(agent.decline(code), new RegExp(`^${code} was already denied at .*; nothing more was done\\.$`));
});

test("codes: found anywhere in a sentence, in any case; a typo or a part never approves", () => {
  const open = ["KPA3", "MX7T"];
  assert.deepEqual(parseReply("yes kpa3", open), { verdict: "approve", code: "KPA3" });
  assert.deepEqual(parseReply("ok KPA3 thanks", open), { verdict: "approve", code: "KPA3" });
  assert.deepEqual(parseReply("sure, go ahead with Kpa3!", open), { verdict: "approve", code: "KPA3" });
  assert.deepEqual(parseReply("KPA3", open), { verdict: "approve", code: "KPA3" });
  // A question about a code isn't an answer.
  assert.equal(parseReply("what was KPA3 for?", open), undefined);
  // Typos, transpositions, parts and extra letters are mismatches, never approvals.
  for (const t of ["yes KAP3", "yes KPA4", "yes kpe3", "yes KPA", "yes KPA3X", "ok PKA3 thanks", "KPA33"])
    assert.deepEqual(parseReply(t, open), { verdict: "mismatch" }, t);
  // A yes with a code that isn't open (expired, or never was).
  assert.deepEqual(parseReply("yes HJ4W", open), { verdict: "mismatch" });
  assert.deepEqual(parseReply("yes KPA3 and MX7T", open), { verdict: "several" });
  // Ordinary words stay conversation, even one a letter off an open code.
  assert.equal(parseReply("that sounds good", open), undefined);
  assert.equal(parseReply("TEAM meeting moved", ["TE4M"]), undefined);
  assert.equal(parseReply("yesterday was fine", open), undefined);
  assert.ok(oneOff("KAP3", "KPA3") && oneOff("KPA", "KPA3") && !oneOff("KPA3", "KPA3") && !oneOff("KAP4", "KPA3"));
  for (let i = 0; i < 200; i++) assert.match(newCode(), /^(?=.*[A-Z])(?=.*\d)[ACDEFHJKMNPRTVWXY3479]{4}$/, "a letter and a digit, so never a word");
});

test("codes: the owner's mismatch answer lists what's open", async () => {
  const { agent } = setup();
  const { code } = await threeEmails(agent);
  const list = ownerList(agent.actions.pending(Date.now()), "America/New_York");
  assert.ok(list.startsWith(`${code}, expires `));
  assert.match(list, /\n1\. Email from work to ann@example\.com: "Lunch"\n2\. .*Dinner.*\n3\. .*Breakfast/);
  assert.ok(!/\(code /.test(list), "not shaped like a request, so a bare yes can't land on it");
  assert.equal(ownerList([], "America/New_York"), "Nothing is waiting for approval.");
});

test("expiry: one line to the owner and one event, once per batch", async () => {
  const { agent } = setup();
  const now = Date.now();
  agent.actions.create("code_ship", { id: "52", diff_hash: "abc" }, "Ship self-edit #52: fix\nDiff: https://x", now);
  const later = now + 12 * 3600_000 + 60_000;
  const got = agent.expired(later);
  assert.equal(got.length, 1);
  const at = formatTime(now + 12 * 3600_000, "America/New_York");
  // A card (src/cards.ts): what expired, its batch, that nothing ran, when.
  assert.equal(got[0]!.notice, `**Approval expired: Ship self-edit #52**\nApproval batch 1 · expired\nNothing in it ran; ask again if you still want it.\n${at}`);
  assert.match(got[0]!.event, /expired unanswered at \d{4}-\d\d-\d\d \d\d:\d\d UTC \(.*New York, local\) \(batch \d+\).*\n1\. code_ship: Ship self-edit #52/);
  assert.deepEqual(agent.expired(later + 60_000), [], "told once");

  const { code } = await threeEmails(agent);
  const three = agent.expired(Date.now() + 31 * 60_000);
  assert.equal(three.length, 1, "a batch expires as one");
  assert.match(three[0]!.notice, /^\*\*Approval expired: .*Lunch.*; .*Dinner.*; .*Breakfast.*\*\*\nApproval batch \d+ · expired\nNothing in it ran; ask again if you still want them\.\n\d{4}-\d\d-\d\d \d\d:\d\d UTC \(.*\)$/);
  assert.ok(!three[0]!.event.includes(code) && !three[0]!.notice.includes(code));
});

test("expiry: rows from before batches aren't reported after a deploy", () => {
  const { db, agent } = setup();
  db.prepare("INSERT INTO pending_actions(code, tool, input, summary, created_at, expires_at, status) VALUES('KKKK', 'note_save', '{}', 'old', 1, 2, 'expired')").run();
  db.prepare("UPDATE pending_actions SET expiry_told = 1").run();
  assert.deepEqual(agent.expired(Date.now()), []);
});

test("dedupe: the same action asked again returns the waiting one's status, not a second approval", async () => {
  const { agent } = setup();
  const run = (input: unknown, id: string) =>
    (agent as unknown as { runTool: (c: unknown, n: string[], p: boolean) => Promise<{ content: string }> }).runTool({ type: "tool_use", id, name: "mail_send", input }, [], true);
  const first = await run(email("ann@example.com", "Lunch"), "t1");
  assert.match(first.content, /"awaiting_owner_approval"/);
  // Same arguments in a different key order are the same action.
  const again = await run({ subject: "Lunch", body: "About Lunch.", to: ["ann@example.com"], account: "work" }, "t2");
  const body = JSON.parse(again.content) as { status: string; untrusted_content: string };
  assert.equal(body.status, "already_awaiting_owner_approval");
  assert.match(body.untrusted_content, /"type": "mail_send"/);
  assert.match(body.untrusted_content, /"expires": /);
  assert.equal(agent.actions.pending(Date.now()).length, 1);
  assert.ok(!again.content.includes(agent.actions.pending(Date.now())[0]!.code));
  // A different action still asks.
  assert.match((await run(email("ann@example.com", "Dinner"), "t3")).content, /"awaiting_owner_approval"/);
  assert.equal(agent.actions.pending(Date.now()).length, 2);
  // An approval made by Mormo's code (a build's ship) is found by its stored input too.
  agent.actions.create("code_ship", { id: "51", diff_hash: "abc" }, "Ship self-edit #51.", Date.now());
  assert.ok(agent.actions.duplicate(askHash("code_ship", { diff_hash: "abc", id: "51" }), Date.now()));
});

test("approvals_pending lists what's open with batch, type, summary and times, never the codes", async () => {
  const { ctx, agent } = setup();
  const { code } = await threeEmails(agent);
  const solo = agent.actions.create("code_ship", { id: "52", diff_hash: "abc" }, "Ship self-edit #52: fix", Date.now());
  const tool = toolByName.get("approvals_pending")!;
  assert.ok(!tool.confirm, "read-only, no approval");
  const out = (await tool.run(tool.input.parse({}), ctx)) as { count: number; untrusted_content: string };
  assert.equal(out.count, 4);
  const text = JSON.stringify(out);
  for (const c of [code, solo]) assert.ok(!new RegExp(c, "i").test(text), `code ${c} in the output`);
  const rows = JSON.parse(out.untrusted_content.replace(/^<untrusted[^>]*>\n/, "").replace(/\n<\/untrusted>$/, "")) as { batch: number; item: string; type: string; summary: string; created: string; expires: string }[];
  assert.deepEqual(rows.map((r) => r.item), ["1 of 3", "2 of 3", "3 of 3", "1 of 1"]);
  assert.equal(new Set(rows.slice(0, 3).map((r) => r.batch)).size, 1, "the three share a batch");
  assert.notEqual(rows[3]!.batch, rows[0]!.batch);
  assert.equal(rows[0]!.type, "mail_send");
  assert.equal(rows[0]!.summary, 'Email from work to ann@example.com: "Lunch"');
  assert.equal(rows[3]!.summary, "Ship self-edit #52");
  assert.ok(rows.every((r) => r.created && r.expires));
});
