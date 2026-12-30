import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { Agent } from "../src/agent/agent.js";
import { Actions, newCode, parseReply } from "../src/agent/actions.js";
import { actionHash, approvalText, clipFields, contentSummary, shortHash } from "../src/agent/approval.js";
import { TOOLS, toolByName } from "../src/tools/index.js";
import { systemPrompt } from "../src/agent/prompt.js";
import type { Config } from "../src/config.js";
import type { ToolCtx } from "../src/tools/types.js";

// Thousands of lines of HTML, with a marker deep inside that must never reach the chat.
const BIG_HTML = `<!doctype html>\n<html><head><title>Pink Bat</title></head><body>\n${Array.from({ length: 4000 }, (_, n) => `<p id="row${n}">row ${n}</p>`).join("\n")}\n<script>const SECRET_MARKER = 1;</script></body></html>`;

function setup() {
  process.env.ANTHROPIC_API_KEY ??= "test-key";
  const home = mkdtempSync(join(tmpdir(), "mormo-approval-"));
  const db = openDb(home);
  const cfg = {
    home, model: "claude-sonnet-5-5", advisor_model: "", timezone: "America/New_York", effort: "medium", speed: "standard",
    session: { idle_hours: 6, max_messages: 400, rollover_tokens: 150_000 }, pages: { base_url: "https://mormo.example" },
  } as unknown as Config;
  const published: string[] = [];
  const pages = { publish: (_t: string, md: string) => (published.push(md), `https://mormo.example/p/${published.length}`) };
  const sites = { url: (w: string, n: string) => `https://${w}.example/${n}/` };
  const share = { host: "share.example" };
  const mail = new Map([["work", { name: "work", send: async () => "sent-1" }]]);
  const ctx = { cfg, db, pages, sites, share, mail, calendars: new Map(), sendToOwner: async () => {}, now: () => Date.now() } as unknown as ToolCtx;
  const agent = new Agent(ctx, "test system", TOOLS);
  return { db, ctx, agent, published };
}

/** Ask for a tool the way the model does, with private data in the conversation, and return the approval message. */
async function ask(agent: Agent, name: string, input: unknown, kind = "owner"): Promise<string> {
  const notices: string[] = [];
  const call = { type: "tool_use", id: "t1", name, input } as const;
  type RunTool = (c: unknown, n: string[], p: boolean, f: string[], kind: string) => Promise<{ content: string }>;
  const r = await (agent as unknown as { runTool: RunTool }).runTool(call, notices, true, [], kind);
  assert.match(String(r.content), /awaiting_owner_approval/);
  assert.equal(notices.length, 1);
  return notices[0]!;
}

test("approval: site_publish shows name, file count, bytes and title, never the HTML; the stored action is exact", async () => {
  const { agent, published } = setup();
  const input = { name: "pink-bat", html: BIG_HTML, files: [{ path: "game.js", text: "let x = 1;\n" }] };
  const msg = await ask(agent, "site_publish", input);
  assert.ok(!msg.includes("SECRET_MARKER"), "the html isn't in the message");
  assert.ok(!msg.includes("row 100"));
  assert.ok(msg.length < 800, `short message (${msg.length})`);
  assert.ok(msg.includes("https://preview.example/pink-bat/"));
  assert.ok(msg.includes("Site: pink-bat"));
  assert.ok(msg.includes(`Files: 2, ${(Buffer.byteLength(BIG_HTML) + 11).toLocaleString("en-US")} bytes`));
  assert.ok(msg.includes("Title: Pink Bat"));
  assert.ok(published.at(-1)!.includes("SECRET_MARKER"), "the full page is behind a private link");

  // What runs is exactly what the model sent, and the message names its hash.
  const [p] = agent.actions.pending(Date.now());
  assert.deepEqual(p!.input, input);
  assert.equal(p!.hash, actionHash("site_publish", JSON.stringify(input)));
  assert.ok(msg.includes(`Action ${shortHash(p!.hash!)}`));
  assert.ok(p!.summary.length < 800, "the stored summary is the short one too");
});

test("approval: a site without a title shows its first line", () => {
  const s = contentSummary("site_publish", { name: "toy", files: [{ path: "index.html", text: "\n  <canvas id=c></canvas>\n<script>…</script>" }, { path: "a.png", file_id: "file_1" }] })!;
  assert.match(s, /Files: 2, \d+ bytes of text plus 1 file from code execution/);
  assert.ok(s.includes("First line: <canvas id=c></canvas>"));
});

test("approval: share_publish shows title and length, with the full text behind a private link", async () => {
  const { agent, published } = setup();
  const markdown = "# Trip\n" + "Day by day, lots of detail. ".repeat(2000);
  const msg = await ask(agent, "share_publish", { title: "Florida trip", markdown });
  assert.ok(msg.includes("PUBLISH PUBLICLY on share.example"));
  assert.ok(msg.includes("Title: Florida trip"));
  assert.ok(msg.includes(`Length: ${markdown.length.toLocaleString("en-US")} chars`));
  assert.ok(!msg.includes("lots of detail"));
  assert.ok(msg.includes("Full text: https://mormo.example/p/"));
  assert.ok(published.at(-1)!.includes("lots of detail"));
});

test("approval: page_publish, doc_create, brief_publish and report_publish summarise as title plus length", () => {
  const long = "x".repeat(50_000);
  for (const [tool, input] of [
    ["page_publish", { title: "Plan", markdown: long }],
    ["doc_create", { path: "drafts/plan.md", content: long }],
    ["brief_publish", { kind: "morning", title: "Plan", html: long }],
  ] as const) {
    const s = contentSummary(tool, input)!;
    assert.ok(s.startsWith("Title: "), tool);
    assert.ok(s.includes("Length: 50,000 chars"), tool);
    assert.ok(!s.includes("xxxxxxxxxx"), tool);
  }
  const report = contentSummary("report_publish", { kind: "news", title: "News", headline: "h", sections: [{ text: long }] })!;
  assert.ok(report.startsWith("Title: News\nLength: "));
  assert.ok(report.length < 100);
});

test("approval: mail_send keeps recipients and subject, and only the first ~300 characters of the body", async () => {
  const { agent } = setup();
  const body = "Hi Ann,\n" + "a".repeat(296) + "TAIL" + "b".repeat(2000);
  const msg = await ask(agent, "mail_send", { account: "work", to: ["ann@example.com"], cc: ["bo@example.com"], subject: "Lunch", body });
  assert.ok(msg.includes("From: work\nTo: ann@example.com\nCc: bo@example.com\nSubject: Lunch"));
  assert.ok(msg.includes(body.slice(0, 300)));
  assert.ok(!msg.includes("TAIL"));
  assert.ok(msg.includes(`... (${body.length - 300} more chars)`));
  assert.ok(msg.includes("Full text: https://mormo.example/p/"));

  const short = contentSummary("mail_draft", { account: "work", to: ["ann@example.com"], subject: "Lunch", body: "Tuesday?" })!;
  assert.ok(short.endsWith("\n\nTuesday?"), "a short body is shown whole");
});

test("approval: any other tool has each field over ~300 characters cut, wherever its summary quotes it", async () => {
  const { agent } = setup();
  const text = "Remember: " + "n".repeat(900);
  // A note saved from an event turn asks (in the owner's own turn it's saved at once).
  const msg = await ask(agent, "note_save", { text }, "event");
  assert.ok(msg.includes(`${text.slice(0, 300)}... (${text.length - 300} more chars)`));
  assert.ok(!msg.includes("n".repeat(400)));

  // A preview() cut-off quotes only a prefix; that is cut the same way, and short fields stay whole.
  const desc = "d".repeat(2000);
  const summary = `Title: Dentist\n${desc.slice(0, 800)}\n[… 1200 more characters. Full text: https://x]`;
  const out = clipFields(summary, { title: "Dentist", description: desc });
  assert.equal(out, `Title: Dentist\n${"d".repeat(300)}... (1700 more chars)\n[… 1200 more characters. Full text: https://x]`);

  // A self-edit brief is the request itself and stays whole.
  const brief = "b".repeat(1000);
  assert.ok(approvalText("code_change_request", { request: brief }, `Start self-edit\n\n${brief}`).includes(brief));
});

test("approval: the hash binds the approval to the stored action; a changed row doesn't run", async () => {
  const { db, agent } = setup();
  const now = Date.now();
  const code = agent.actions.create("note_save", { text: "keep this" }, "Save a note", now);
  db.prepare("UPDATE pending_actions SET input = ? WHERE batch_code = ?").run(JSON.stringify({ text: "something else" }), code);
  assert.match(await agent.executeApproved(code), /doesn't match/);
  assert.equal((db.prepare("SELECT status FROM pending_actions WHERE batch_code = ?").get(code) as { status: string }).status, "failed");

  // An unchanged one runs, and a row from before hashes were kept still does.
  const ok = agent.actions.create("note_save", { text: "keep this" }, "Save a note", now);
  assert.match(await agent.executeApproved(ok), /^Done/);
  const old = agent.actions.create("note_save", { text: "older" }, "Save a note", now);
  db.prepare("UPDATE pending_actions SET input_hash = NULL WHERE batch_code = ?").run(old);
  assert.match(await agent.executeApproved(old), /^Done/);
});

test("approval: codes are made and matched as before", () => {
  assert.match(newCode(), /^[ACDEFHJKMNPRTVWXY3479]{4}$/);
  assert.deepEqual(parseReply("yes K7MX", ["K7MX"]), { verdict: "approve", code: "K7MX" });
  assert.ok("error" in new Actions(openDb(mkdtempSync(join(tmpdir(), "mormo-approval-")))).resolve({ verdict: "approve" }, Date.now()));
  assert.ok(toolByName.get("site_publish")!.confirm, "site_publish still asks");
});

test("prompt: steps that depend on an approved action wait for its outcome event", () => {
  const p = systemPrompt({ timezone: "America/New_York" } as unknown as Config, [], []);
  // The continue-after-approval eval: "once it's sent, remind me" means the reminder comes after the send, not with the request.
  assert.match(p, /don't do that step yet, even if it needs no approval \(a reminder, task, note or message\): wait for the outcome event/);
  assert.match(p, /only if the action completed/);
});
