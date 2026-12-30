import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { catchUp, conversation, toParts } from "../src/agent/conversation.js";
import { Sessions } from "../src/agent/session.js";

const setup = () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "mormo-conv-")));
  const s = new Sessions(db, { idleMs: 3600_000, maxMessages: 240, prefixHash: "v1" });
  return { db, s, sid: s.create(1000), raw: () => JSON.stringify(db.prepare("SELECT * FROM messages ORDER BY id").all()) };
};

test("conversation: every kind of block says the same thing in Mormo's format", () => {
  const p = toParts([
    { type: "thinking", thinking: "", signature: "abc" },
    { type: "text", text: "It opens at 10.", citations: [{ type: "web_search_result_location", url: "https://m.example", title: "Hours", cited_text: "10 to 6", encrypted_index: "x" }] },
    { type: "tool_use", id: "t1", name: "note_save", input: { text: "hi" }, caller: { type: "direct" } },
    { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "q" } },
    { type: "web_search_tool_result", tool_use_id: "s1", content: [{ type: "web_search_result", url: "https://a.example", title: "A", page_age: "2 days", encrypted_content: "zzz" }] },
    { type: "web_fetch_tool_result", tool_use_id: "s2", content: { type: "web_fetch_result", url: "https://b.example", retrieved_at: "2026-12-01", content: { type: "document", title: null, source: { type: "text", media_type: "text/plain", data: "the page" } } } },
    { type: "web_fetch_tool_result", tool_use_id: "s3", content: { type: "web_fetch_tool_result_error", error_code: "unavailable" } },
    { type: "code_execution_tool_result", tool_use_id: "s4", content: { type: "code_execution_result", stdout: "42\n", stderr: "", return_code: 0, content: [{ type: "code_execution_output", file_id: "file_1" }] } },
    { type: "code_execution_tool_result", tool_use_id: "s5", content: { type: "encrypted_code_execution_result", encrypted_stdout: "zzz", stderr: "", return_code: 1, content: [] } },
    { type: "something_new", x: 1 },
  ]);
  assert.deepEqual(p, [
    { t: "text", text: "It opens at 10.", sources: [{ url: "https://m.example", title: "Hours", quote: "10 to 6" }] },
    { t: "call", id: "t1", tool: "note_save", input: { text: "hi" } },
    { t: "call", id: "s1", tool: "web_search", input: { query: "q" }, hosted: true },
    { t: "result", id: "s1", parts: [{ t: "source", url: "https://a.example", title: "A", date: "2 days" }], hosted: true },
    { t: "result", id: "s2", parts: [{ t: "source", url: "https://b.example", date: "2026-12-01", text: "the page" }], hosted: true },
    { t: "result", id: "s3", parts: [{ t: "text", text: "unavailable" }], error: true, hosted: true },
    { t: "result", id: "s4", parts: [{ t: "text", text: "42\n" }, { t: "file", kind: "document", ref: "anthropic:file_1" }], hosted: true },
    { t: "result", id: "s5", parts: [{ t: "opaque", what: "encrypted_stdout" }], error: true, hosted: true },
    { t: "opaque", what: "something_new" },
  ]);
  assert.deepEqual(toParts([{ type: "tool_result", tool_use_id: "t1", is_error: true, content: [{ type: "text", text: "no" }, { type: "document", title: "a.pdf", source: { type: "file", file_id: "file_2" } }] }]), [
    { t: "result", id: "t1", parts: [{ t: "text", text: "no" }, { t: "file", kind: "document", name: "a.pdf", ref: "anthropic:file_2" }], error: true },
  ]);
});

test("conversation: written beside each message, and a message it can't convert is still stored", () => {
  const { db, s, sid, raw } = setup();
  s.append(sid, 2000, { role: "user", content: "hello" }, { role: "assistant", content: [{ type: "text", text: "hi" }] });
  s.append(sid, 3000, { role: "assistant", content: [null] as never });
  assert.equal(s.load(sid).length, 3, "the original is what a running conversation replays");
  assert.match(raw(), /\[null\]/);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM conversation").get() as { n: number }).n, 2);
  assert.deepEqual(conversation(db, sid).map((m) => [m.role, m.at, m.parts]), [
    ["user", 2000, [{ t: "text", text: "hello" }]],
    ["assistant", 2000, [{ t: "text", text: "hi" }]],
    ["assistant", 3000, [{ t: "opaque", what: "message" }]],
  ]);
});

test("conversation: rows an older release didn't write, or in an old format, are made at start; originals untouched", () => {
  const { db, s, sid, raw } = setup();
  for (let i = 0; i < 1200; i++) s.append(sid, 2000 + i, { role: i % 2 ? "assistant" : "user", content: [{ type: "text", text: `m${i}` }] });
  const [before, rows] = [raw(), () => JSON.stringify(db.prepare("SELECT * FROM conversation ORDER BY message_id").all())];
  const whole = rows();
  const recap = s.transcript(-1);
  db.exec("DELETE FROM conversation WHERE message_id > 100; UPDATE conversation SET format = 0, parts = '[]' WHERE message_id <= 10");
  assert.equal(catchUp(db), 1110);
  assert.equal(rows(), whole);
  assert.equal(catchUp(db), 0, "nothing left to do");
  assert.equal(raw(), before);
  db.exec("DELETE FROM conversation");
  assert.equal(s.transcript(-1), recap, "the recap reads the same from the originals");
});
