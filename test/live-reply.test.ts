import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { openDb } from "../src/db.js";
import { Agent, afterFallback } from "../src/agent/agent.js";
import { releasable, type FactVerdict } from "../src/agent/factcheck.js";
import { AppChat, ChatLog } from "../src/app-chat.js";
import { doingWhat, settled } from "../src/chat-live.js";
import { OWNER } from "../src/bot/passkey.js";
import { TOOLS } from "../src/tools/index.js";
import type { Config } from "../src/config.js";
import type { ToolCtx } from "../src/tools/types.js";

// Replies shown in the app while they're written: what may be shown (never text the fact check
// could hold), what is kept (the same as without streaming), and the stream the app listens to.

type Block = Record<string, unknown> & { type: string };
type Step = { content: Block[]; stop?: string; cut?: boolean };
const USAGE = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

/** The API as the SDK sees it: scripted steps, streamed word by word or whole. */
async function api(steps: Step[]) {
  const asked: { stream: boolean; messages: { role: string; content: Block[] }[] }[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    asked.push({ stream: !!body.stream, messages: body.messages });
    const s = steps.shift();
    if (!s) return void res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "asked too often" } }));
    const msg = { id: "msg_1", type: "message", role: "assistant", model: body.model, stop_reason: s.stop ?? "end_turn", stop_sequence: null, usage: USAGE };
    if (!body.stream) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...msg, content: s.content }));
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type: string, d: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
    send("message_start", { message: { ...msg, content: [], stop_reason: null } });
    s.content.forEach((b, index) => {
      const delta = (d: object) => send("content_block_delta", { index, delta: d });
      send("content_block_start", { index, content_block: b.type === "text" ? { ...b, text: "" } : b.type === "tool_use" ? { ...b, input: {} } : b.type === "thinking" ? { ...b, signature: "" } : b });
      if (b.type === "text") for (const w of String(b.text).match(/\s*\S+/g) ?? []) delta({ type: "text_delta", text: w });
      if (b.type === "tool_use") for (const p of JSON.stringify(b.input).match(/.{1,7}/g)!) delta({ type: "input_json_delta", partial_json: p });
      if (b.type === "thinking") delta({ type: "signature_delta", signature: b.signature });
      send("content_block_stop", { index });
    });
    if (s.cut) return void setTimeout(() => res.destroy(), 20);
    send("message_delta", { delta: { stop_reason: s.stop ?? "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
    send("message_stop", {});
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { asked, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, stop: () => void (server.closeAllConnections(), server.close()) };
}

async function setup(steps: Step[], verdict?: FactVerdict) {
  const a = await api(steps);
  const db = openDb(mkdtempSync(join(tmpdir(), "mormo-live-")));
  const cfg = {
    home: tmpdir(), model: "claude-sonnet-5-5", advisor_model: "", timezone: "UTC", effort: "medium", speed: "standard",
    session: { idle_hours: 6, max_messages: 400, rollover_tokens: 150_000 }, pages: { base_url: "https://mormo.example" }, fact_check: { enabled: true, model: "m", timeout_ms: 1000 },
  } as unknown as Config;
  const ctx = { cfg, db, mail: new Map(), calendars: new Map(), sendToOwner: async () => {}, now: () => Date.now(), turnKind: "owner", ...(verdict ? { factCheck: async () => verdict } : {}) } as unknown as ToolCtx;
  const agent = new Agent(ctx, "test system", TOOLS);
  (agent as unknown as { client: unknown }).client = new Anthropic({ apiKey: "test", baseURL: a.url, maxRetries: 0 });
  const stored = () => (db.prepare("SELECT content FROM messages WHERE role = 'assistant' ORDER BY id").all() as { content: string }[]).map((r) => JSON.parse(r.content));
  return { ...a, agent, stored };
}

const say = (text: string): Block => ({ type: "text", text, citations: null });

test("live reply: before a lookup only sentences the fact check can't hold are shown; after one, every word", () => {
  const q = "[Mon] \nhow was it";
  assert.equal(releasable(q, "Sounds good. I will do th", [], ""), "Sounds good.");
  assert.equal(releasable(q, "Sounds good. It costs $40 there. Enjoy it. ", [], ""), "Sounds good.", "stops at the first claim, and doesn't pick up after it");
  assert.equal(releasable("which restaurants are good", "Sure thing. Go on. ", [], ""), "", "a question about places waits for a search");
  assert.equal(releasable("which restaurants are good", "Lucali, 575 Main St, is op", ["web_search"], ""), "Lucali, 575 Main St, is");
  assert.equal(releasable(q, "It costs $40 the", [], "", false), "It costs $40", "with no fact check there is nothing to wait for");
  assert.equal(releasable(q, "Sounds good. Yes", ["web_search"], "Sounds good."), "Sounds good.", "never shorter than what is already up");
});

test("live reply: unfinished markdown isn't shown half-made", () => {
  assert.equal(settled("Done. **Dinner"), "Done. ");
  assert.equal(settled("Done. **Dinner** at `se"), "Done. **Dinner** at ");
  assert.equal(settled("See [the page](https://exa"), "See ");
  assert.equal(settled("See [the page](https://a.example) now"), "See [the page](https://a.example) now");
  assert.equal(settled("Here:\n| a | b"), "Here:\n");
});

test("live reply: every tool has words for what it's doing", () => {
  for (const t of TOOLS) assert.ok(doingWhat(t.name), t.name);
  assert.equal(doingWhat("mail_search"), "Checking mail");
  assert.equal(doingWhat("secret_get"), "Working on it");
});

test("live reply: a streamed turn with a tool call shows its text and stores exactly what an unstreamed one does", async () => {
  const steps = (): Step[] => [
    { stop: "tool_use", content: [{ type: "thinking", thinking: "", signature: "sig" }, { type: "tool_use", id: "t1", name: "reminder_list", input: {} }] },
    { content: [say("You have no reminders. Want one?")] },
  ];
  const live = await setup(steps());
  const plain = await setup(steps());
  try {
    const shown: string[] = [];
    const tools: string[] = [];
    const r = await live.agent.ownerTurn("any reminders", [], (t, tool) => (tool ? tools.push(tool) : shown.push(t)));
    assert.deepEqual(tools, ["reminder_list"], "and says what it's doing");
    assert.equal(r.reply, "You have no reminders. Want one?");
    assert.ok(shown.length > 1 && shown.every((t) => r.reply.startsWith(t)), JSON.stringify(shown));
    assert.equal((await plain.agent.ownerTurn("any reminders")).reply, r.reply);
    assert.deepEqual([live.asked.map((a) => a.stream), plain.asked.map((a) => a.stream)], [[true, true], [false, false]], "only a turn someone is watching is streamed");
    assert.deepEqual(live.stored(), plain.stored());
    assert.deepEqual(live.asked[1]!.messages[1], plain.asked[1]!.messages[1], "and sends the same turn back");
  } finally {
    live.stop();
    plain.stop();
  }
});

test("live reply: a claim the fact check sends back is never shown, and the harmless start is taken back", async () => {
  const s = await setup(
    [
      { content: [say("Happy to help. The tower is run by Ann Lee today.")] },
      { content: [{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "tower" } }, { type: "web_search_tool_result", tool_use_id: "s1", content: [] }, say("It is run by Bo Ray, per tower.example.")] },
    ],
    { verdict: "verify", claims: ["who runs it"], kinds: ["role"], places: false, operational: false },
  );
  try {
    const shown: string[] = [];
    const r = await s.agent.ownerTurn("who runs the tower", [], (t, tool) => void (tool || shown.push(t)));
    assert.equal(r.reply, "It is run by Bo Ray, per tower.example.");
    assert.ok(!shown.some((t) => t.includes("Ann")), JSON.stringify(shown));
    assert.deepEqual(shown.slice(0, 2), ["Happy to help.", ""]);
    assert.match(shown.at(-1)!, /^It is run by Bo Ray/, "after the search the answer shows as it's written");
  } finally {
    s.stop();
  }
});

test("live reply: a stream that breaks off is asked again whole, once; an error before it starts is passed on", async () => {
  const s = await setup([{ content: [say("All set. Bye")], cut: true }, { content: [say("All set. Bye now.")] }]);
  try {
    assert.equal((await s.agent.ownerTurn("ok", [], () => {})).reply, "All set. Bye now.");
    assert.deepEqual(s.asked.map((a) => a.stream), [true, false]);
    await assert.rejects(s.agent.ownerTurn("again", [], () => {}), Anthropic.BadRequestError);
    assert.equal(s.asked.length, 3, "not asked twice");
  } finally {
    s.stop();
  }
});

test("live reply: after a mid-stream fallback the first model's calls and thinking are dropped", () => {
  const fb = { type: "fallback" };
  const content = [{ type: "thinking" }, { type: "text" }, { type: "tool_use", id: "a" }, { type: "server_tool_use", id: "b" }, { type: "server_tool_use", id: "c" }, { type: "web_search_tool_result", tool_use_id: "c" }, fb, { type: "thinking" }, { type: "tool_use", id: "d" }];
  assert.deepEqual(afterFallback(content), [content[1], content[4], content[5], fb, content[7], content[8]]);
  const plain = [{ type: "thinking" }, { type: "tool_use", id: "a" }];
  assert.equal(afterFallback(plain), plain);
});

/** The app's stream route on its own server, for a signed-in owner. */
async function route() {
  const db = openDb(mkdtempSync(join(tmpdir(), "mormo-stream-")));
  const log = new ChatLog(db);
  let signedIn = true;
  const chat = new AppChat({
    log, baseUrl: "https://mormo.example", tz: "UTC", pending: () => [], say: () => {}, approve: () => {}, decline: () => {}, signedIn: () => signedIn, streamCheckMs: 30,
    state: (k: string | number) => (k === "ACD3" ? { batch: 7, state: "pending", items: [] } : undefined),
  } as unknown as ConstructorParameters<typeof AppChat>[0]);
  const server = createServer((req: IncomingMessage, res: ServerResponse) => void chat.handle(req, res, new URL(req.url!, "http://x"), {}, OWNER));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/app/chat/stream`;
  return { log, url, signOut: () => (signedIn = false), stop: () => void (server.closeAllConnections(), server.close()) };
}

test("live reply: the app's stream sends the draft without codes, then says to fetch, and ends with the session", async () => {
  const s = await route();
  try {
    assert.equal((await fetch(s.url, { headers: { "sec-fetch-site": "same-site" } })).status, 403);
    const res = await fetch(s.url);
    assert.match(res.headers.get("content-type")!, /event-stream/);
    assert.match(res.headers.get("cache-control")!, /no-transform/, "a proxy mustn't hold it back to compress it");
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let seen = "";
    const until = async (re: RegExp) => {
      while (!re.test(seen)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`ended before ${re}: ${seen}`);
        seen += value;
      }
      const got = seen;
      seen = "";
      return got;
    };
    await until(/data: \{\}/);
    const looking = s.log.live.draft();
    looking.show("", "code_execution");
    await until(/"Looking it up"/);
    looking.show("", "web_search");
    looking.show("", "code_execution");
    assert.match(await until(/doing/), /\{"doing":"Searching the web"\}/);
    looking.end();
    await until(/data: \{\}/);
    const [first, second] = [s.log.live.draft(), s.log.live.draft()];
    first.show("Waiting on ACD3 and");
    const draft = await until(/"doc"/);
    assert.match(draft, /Waiting on batch 7 and/);
    assert.doesNotMatch(draft, /ACD3/);
    second.show("Next one");
    first.end();
    assert.equal(s.log.live.text, "Next one", "a turn ending leaves the next one's draft");
    s.log.add("mormo", "app", "an alert", 0, [], "alert");
    assert.equal(s.log.live.text, "Next one", "so does an alert");
    s.log.add("mormo", "app", "Next one, done");
    assert.equal(s.log.live.text, undefined, "the finished reply replaces it");
    await until(/data: \{\}/);
    s.signOut();
    while (!(await reader.read()).done);
  } finally {
    s.stop();
  }
});
