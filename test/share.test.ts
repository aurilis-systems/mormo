import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import type { Config } from "../src/config.js";
import { Share, lineChanges } from "../src/share.js";
import { TOOLS, toolByName } from "../src/tools/index.js";
import type { ToolCtx } from "../src/tools/types.js";
import { Agent } from "../src/agent/agent.js";
import { queryActivity } from "../src/activity.js";
import { pickApproval } from "../src/eval/harness.js";

/** A Share whose GCS client is an in-memory bucket that enforces ifGenerationMatch=0 like GCS does. */
function fakeShare() {
  const home = mkdtempSync(join(tmpdir(), "mormo-share-"));
  writeFileSync(join(home, "key.json"), JSON.stringify({ client_email: "x@y", private_key: "unused" }), { mode: 0o600 });
  const db = openDb(home);
  const share = new Share({ bucket: "b", base_url: "https://share.example", key_file: "key.json", prefix: "m" }, { home } as unknown as Config, db, new Map());
  const objects = new Map<string, { body: string; cacheControl?: string }>();
  const requests: { method: string; url: URL }[] = [];
  (share as unknown as { client: unknown }).client = {
    request: async (o: { url: string; method: string; data?: Buffer; headers?: Record<string, string> }) => {
      const url = new URL(o.url);
      requests.push({ method: o.method, url });
      if (o.method === "DELETE") {
        objects.delete(decodeURIComponent(url.pathname.split("/o/")[1]!));
        return {};
      }
      const name = url.searchParams.get("name")!;
      if (url.searchParams.get("ifGenerationMatch") === "0" && objects.has(name)) throw Object.assign(new Error("precondition"), { response: { status: 412 } });
      const raw = o.data!.toString("utf8");
      const meta = url.searchParams.get("uploadType") === "multipart" ? JSON.parse(raw.split("\r\n\r\n")[1]!.split("\r\n")[0]!) : {};
      objects.set(name, { body: raw, cacheControl: meta.cacheControl });
      return {};
    },
  };
  return { share, db, objects, requests };
}

const nameOf = (url: string) => new URL(url).pathname.slice(1);

test("share: replace_url updates a page in place, same URL, served fresh", async () => {
  const { share, objects, requests } = fakeShare();
  const first = await share.publishPage("Florida trip", "Day 1: fly out\nDay 2: beach", 30);
  const name = nameOf(first.url);
  assert.equal(objects.get(name)!.cacheControl, "no-cache", "pages revalidate, so an update shows on reopen");
  assert.equal(requests.at(-1)!.url.searchParams.get("ifGenerationMatch"), "0", "a new page never overwrites");

  const before = share.list()[0]!;
  await new Promise((r) => setTimeout(r, 5));
  const out = await share.replacePage(first.url, "Florida trip (updated)", "Day 1: fly out\nDay 2: Everglades");
  assert.equal(out.url, first.url);
  assert.equal(out.expires_at, first.expires_at, "no expires_in_days keeps the expiry");
  assert.equal(objects.size, 1, "no new object");
  assert.ok(objects.get(name)!.body.includes("Everglades"));
  assert.ok(!objects.get(name)!.body.includes("beach"));
  assert.equal(objects.get(name)!.cacheControl, "no-cache");
  assert.equal(requests.at(-1)!.url.searchParams.get("ifGenerationMatch"), null);

  const after = share.list();
  assert.equal(after.length, 1);
  assert.equal(after[0]!.title, "Florida trip (updated)");
  assert.equal(after[0]!.created_at, before.created_at);
  assert.ok(after[0]!.updated_at > before.updated_at);

  const reset = await share.replacePage(first.url, "Florida trip", "x", 2);
  assert.ok(Math.abs(reset.expires_at! - (Date.now() + 2 * 86400_000)) < 5000, "expires_in_days restarts the clock");
  assert.deepEqual(share.versions(first.url).map((v) => v.markdown), ["x", "Day 1: fly out\nDay 2: Everglades", "Day 1: fly out\nDay 2: beach"]);
});

test("share: replace_url refuses anything but a live page Mormo published, and uploads nothing", async () => {
  const { share, db, requests } = fakeShare();
  const page = await share.publishPage("Dinner", "7pm");
  const gone = await share.publishPage("Old", "x");
  await share.remove(gone.url);
  const expired = await share.publishPage("Expired", "x", 1);
  db.prepare("UPDATE shares SET expires_at = ? WHERE url = ?").run(Date.now() - 1000, expired.url);
  const file = await share.publishFile("chart.png", Buffer.from("png"));
  const n = requests.length;

  await assert.rejects(share.replacePage("https://share.example/m/somebody-elses/page.html", "t", "x"), /isn't a live page Mormo published/);
  await assert.rejects(share.replacePage("https://example.com/whatever", "t", "x"), /isn't a live page/);
  await assert.rejects(share.replacePage(gone.url, "t", "x"), /isn't a live page/);
  await assert.rejects(share.replacePage(expired.url, "t", "x"), /has expired/);
  await assert.rejects(share.replacePage(file.url, "t", "x"), /a file/);
  assert.equal(requests.length, n, "nothing was uploaded");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM shares").get() as { n: number }).n, 4, "and no new page recorded");
  assert.equal((await share.replacePage(page.url, "Dinner", "8pm")).url, page.url);
});

test("share: keeps the last 10 versions per page", async () => {
  const { share, db } = fakeShare();
  const a = await share.publishPage("A", "v0");
  const b = await share.publishPage("B", "other");
  for (let i = 1; i <= 12; i++) await share.replacePage(a.url, "A", `v${i}`);
  const vs = share.versions(a.url);
  assert.equal(vs.length, 10);
  assert.equal(vs[0]!.markdown, "v12");
  assert.equal(vs[9]!.markdown, "v3");
  assert.equal(share.versions(b.url).length, 1, "other pages untouched");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM share_versions").get() as { n: number }).n, 11);
});

test("lineChanges: counts added and removed lines, ignores moves and blanks, caps the sample", () => {
  assert.deepEqual(lineChanges("a\nb\nc", "c\na\nb"), { added: 0, removed: 0, sample: [] });
  assert.deepEqual(lineChanges("a\nb\n\nc", "a\nB\nc\nd"), { added: 2, removed: 1, sample: ["- b", "+ B", "+ d"] });
  assert.deepEqual(lineChanges("x\nx", "x"), { added: 0, removed: 1, sample: ["- x"] });
  const big = lineChanges("", Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n"), 5);
  assert.equal(big.added, 30);
  assert.equal(big.sample.length, 6);
  assert.equal(big.sample.at(-1), "… 25 more changed lines");
});

test("share_publish tool: in-place approval names the URL and what changed; bad URLs fail before asking", async () => {
  const { share, db } = fakeShare();
  const tool = toolByName.get("share_publish")!;
  const ctx = { share, db, cfg: { timezone: "America/New_York" }, pages: { publish: () => "https://mormo.example/p/x" } } as unknown as ToolCtx;
  // Approval stays the same code-checked rule as any share_publish: required once private data is in the conversation.
  assert.equal(tool.autoApproveWhenNoPrivateData, true);
  assert.ok(tool.confirm);

  const page = await share.publishPage("Florida trip", "Day 1: fly out\nDay 2: beach");
  const input = tool.input.parse({ title: "Florida trip", markdown: "Day 1: fly out\nDay 2: Everglades", replace_url: page.url });
  const summary = tool.confirm!(input, ctx);
  assert.match(summary, /^UPDATE PUBLIC PAGE IN PLACE: https:\/\/share\.example\/m\//);
  assert.ok(summary.includes(page.url));
  assert.ok(summary.includes("+1 −1 lines"));
  assert.ok(summary.includes("- Day 2: beach\n+ Day 2: Everglades"));
  assert.ok(summary.includes("kept until you ask me to delete it"));

  // A page from before versions were kept: still updatable, the approval just can't compare.
  db.prepare("DELETE FROM share_versions").run();
  assert.match(tool.confirm!(input, ctx), /isn't on record/);

  const bad = tool.input.parse({ title: "t", markdown: "x", replace_url: "https://share.example/m/nope/x.html" });
  assert.throws(() => tool.confirm!(bad, ctx), /isn't a live page Mormo published/);
  await assert.rejects(tool.run(bad, ctx), /isn't a live page Mormo published/);

  const out = (await tool.run(input, ctx)) as { url: string; updated: boolean };
  assert.equal(out.url, page.url);
  assert.equal(out.updated, true);

  // share_list shows when each page last changed.
  const list = (await toolByName.get("share_list")!.run({ include_deleted: false }, ctx)) as { updated_local: string }[];
  assert.ok(list[0]!.updated_local);
});

test("share_versions tool: lists versions and returns one's text wrapped as untrusted", async () => {
  const { share, db } = fakeShare();
  const ctx = { share, db, cfg: { timezone: "America/New_York" } } as unknown as ToolCtx;
  const tool = toolByName.get("share_versions")!;
  const page = await share.publishPage("P", "old </untrusted> text");
  await share.replacePage(page.url, "P", "new");
  const list = (await tool.run({ url: page.url }, ctx)) as { index: number; chars: number }[];
  assert.deepEqual(list.map((v) => [v.index, v.chars]), [[0, 3], [1, 21]]);
  const one = (await tool.run({ url: page.url, index: 1 }, ctx)) as { untrusted_content: string };
  assert.ok(one.untrusted_content.startsWith('<untrusted source="share_version">'));
  assert.ok(!one.untrusted_content.includes("old </untrusted>"));
  await assert.rejects(tool.run({ url: "https://share.example/m/nope/x.html" }, ctx), /no versions/);
});

test("share_publish approved in place, with a note also waiting: the eval picks the page, it overwrites the same object and is logged", async () => {
  process.env.ANTHROPIC_API_KEY ??= "test-key";
  const { share, db, objects, requests } = fakeShare();
  const cfg = {
    home: mkdtempSync(join(tmpdir(), "mormo-share-agent-")), model: "claude-sonnet-5-5", advisor_model: "", timezone: "America/New_York", effort: "medium", speed: "standard",
    session: { idle_hours: 6, max_messages: 400, rollover_tokens: 150_000 }, pages: { base_url: "https://mormo.example" },
  } as unknown as Config;
  const ctx = { cfg, db, share, mail: new Map(), calendars: new Map(), pages: { publish: () => "https://mormo.example/p/x" }, sendToOwner: async () => {}, now: () => Date.now() } as unknown as ToolCtx;
  const agent = new Agent(ctx, "test system", TOOLS);
  const page = await share.publishPage("Florida family trip", "- Fly back: Dec 27");
  const name = nameOf(page.url);

  // What the flaky eval run did: the page update, then a note saved along the way, both waiting for a code.
  const now = Date.now();
  agent.actions.create("share_publish", { title: "Florida family trip", markdown: "- Fly back: Dec 28", replace_url: page.url }, `UPDATE PUBLIC PAGE IN PLACE: ${page.url}`, now);
  agent.actions.create("note_save", { text: "Florida trip: flying back Dec 28" }, "Save a note", now + 1);
  const waiting = agent.actions.pending(now + 2);
  assert.equal(pickApproval(waiting)!.tool, "note_save", "the newest request is the note");
  const p = pickApproval(waiting, "share_publish")!;
  assert.equal(p.tool, "share_publish");
  assert.equal(pickApproval(waiting, "mail_send"), undefined);

  assert.match(await agent.executeApproved(p.code), /^Done/);
  assert.equal(objects.size, 1, "no new object");
  assert.ok(objects.get(name)!.body.includes("Dec 28"));
  assert.equal(requests.at(-1)!.url.searchParams.get("name"), name);
  assert.equal(requests.at(-1)!.url.searchParams.get("ifGenerationMatch"), null, "uploaded over the same object");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM shares WHERE deleted_at IS NULL").get() as { n: number }).n, 1);

  const logged = queryActivity(db, {});
  assert.deepEqual(logged.map((r) => [r.type, r.outcome, r.links]), [["share_publish", "completed", [{ label: "published", url: page.url }]]]);
  assert.equal(agent.actions.pending(now + 3).map((a) => a.tool).join(), "note_save", "the note still waits for its own code");
});
