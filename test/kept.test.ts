import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { KeptFiles } from "../src/kept.js";
import { ChatUploads, KEEP_MS } from "../src/app-uploads.js";
import { ApiHealth } from "../src/apihealth.js";
import { Sessions } from "../src/agent/session.js";
import { Agent } from "../src/agent/agent.js";
import { TOOLS } from "../src/tools/index.js";
import type { ToolCtx } from "../src/tools/types.js";

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("a photo")]);

function setup() {
  const home = mkdtempSync(join(tmpdir(), "mormo-kept-"));
  const db = openDb(home);
  new ApiHealth({ db, tz: "UTC", send: async () => {}, probe: async () => {}, onRecovered: () => {} }); // makes api_queue
  const kept = new KeptFiles(db, join(home, "files"));
  mkdirSync(join(home, "in"));
  const sent = (name: string, data: Buffer | string) => (writeFileSync(join(home, "in", name), data), join(home, "in", name));
  return { home, db, kept, sent };
}

test("kept files: a photo outlives the channel's copy and is found by the id the conversation uses", () => {
  const { home, kept, sent } = setup();
  const path = sent("1", JPEG);
  const id = kept.keep(path, { type: "image/jpeg", note: "the boiler label", at: 5 })!;
  kept.link(id, "anthropic:file_1");
  rmSync(path);
  assert.deepEqual(kept.open("anthropic:file_1")!.data, JPEG);
  // The same photo again is one file, now under both names.
  const again = kept.keep(sent("2", JPEG), { type: "image/jpeg", note: "again", at: 9 })!;
  assert.equal(again, id);
  assert.equal(readdirSync(join(home, "files")).length, 1);
  assert.deepEqual(kept.list("AGAIN").map((f) => [f.id, f.at]), [[id, 9]]);
  assert.equal(kept.list("nothing like it").length, 0);
  assert.equal(kept.keep(sent("3", "voice"), { type: "audio/mp4", at: 1 }), undefined);
});

test("kept files: a delete takes every copy here; the provider's waits until nothing can replay it", () => {
  const { home, db, kept, sent } = setup();
  const path = sent("1", JPEG);
  const id = kept.keep(path, { type: "image/jpeg", at: 5 })!;
  kept.link(id, "anthropic:file_1");
  const s = new Sessions(db, { idleMs: 1e9, maxMessages: 99, prefixHash: "x" });
  const photo = [{ type: "image", source: { type: "file", file_id: "file_1" } }] as never;
  s.append(s.create(1), 1, { role: "user", content: photo });
  assert.deepEqual(kept.unused(), [], "nothing deleted yet");
  assert.equal(kept.delete(id), true);
  assert.equal(existsSync(path), false);
  assert.deepEqual(readdirSync(join(home, "files")), []);
  assert.equal(kept.open("anthropic:file_1"), undefined);
  assert.deepEqual(kept.unused(), [], "the conversation would be refused without it");
  db.prepare("INSERT INTO api_queue(at, text, blocks) VALUES(1, '', ?)").run(JSON.stringify(photo));
  s.create(2);
  assert.deepEqual(kept.unused(), [], "a queued message still needs it");
  db.exec("DELETE FROM api_queue");
  assert.deepEqual(kept.unused(), ["file_1"]);
  kept.forget("file_1");
  assert.deepEqual(kept.unused(), []);
  assert.equal(kept.delete(id), false);
});

test("kept files: a photo sent in the app still opens after its day, until it's deleted", () => {
  const { home, db, kept } = setup();
  let now = 1000;
  const dir = join(home, "app", "uploads");
  const up = new ChatUploads(db, dir, () => now, kept);
  const [a, b] = [up.put(JPEG, "image/jpeg", "a.jpg"), up.put(Buffer.from("words"), "text/plain", "b.txt")];
  const [photo] = up.take([a.id, b.id]);
  const id = kept.keep(photo!.path, { type: photo!.contentType, name: photo!.filename, at: now })!;
  now += KEEP_MS + 1;
  up.prune();
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(up.file(a.id)!.data, JPEG);
  assert.deepEqual([up.get(a.id)!.gone, up.get(b.id)!.gone], [0, 1]);
  kept.delete(id);
  assert.equal(up.file(a.id), undefined);
  assert.equal(up.get(a.id)!.gone, 1);
});

test("file_delete: at once when the owner asks; from any other turn it asks and names the file", async () => {
  process.env.ANTHROPIC_API_KEY ??= "test-key";
  const { home, db, kept, sent } = setup();
  const id = kept.keep(sent("1", JPEG), { type: "image/jpeg", note: "my passport", at: Date.UTC(2026, 11, 1) })!;
  const other = kept.keep(sent("2", "%PDF-"), { type: "application/pdf", at: 1 })!;
  const cfg = { home, model: "claude-sonnet-5-5", advisor_model: "", timezone: "UTC", effort: "medium", speed: "standard", session: { idle_hours: 6, max_messages: 400, rollover_tokens: 150_000 }, pages: { base_url: "https://m.example" } };
  const agent = new Agent({ cfg, db, kept, pages: {}, mail: new Map(), calendars: new Map(), sendToOwner: async () => {}, now: () => 1 } as unknown as ToolCtx, "test", TOOLS);
  type Run = { runTool(c: unknown, n: string[], p: boolean, f: string[], kind: string): Promise<{ content: string; is_error?: boolean }> };
  const call = async (kind: string, id: number) => {
    const notices: string[] = [];
    const r = await (agent as unknown as Run).runTool({ type: "tool_use", id: "t", name: "file_delete", input: { id } }, notices, true, [], kind);
    return { r, notices };
  };
  const asked = await call("event", id);
  assert.match(asked.notices.join(), /my passport/);
  assert.ok(kept.get(id));
  const own = await call("owner", other);
  assert.match(String(own.r.content), /"deleted":\s*2/);
  assert.equal(kept.get(other), undefined);
});
