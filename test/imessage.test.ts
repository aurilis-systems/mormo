import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { ChatDb, decodeAttributedBody, appleDate, normalizeHandle } from "../src/relay/chatdb.js";
import { Sender } from "../src/relay/send.js";
import { createRelayServer } from "../src/relay/server.js";
import { IMessageChannel, acceptRelayEvent } from "../src/channels/imessage.js";
import { MultiChannel } from "../src/channels/multi.js";
import type { Channel, InboundMessage } from "../src/channels/types.js";

const OWNER = "+16465550100";
const STRANGER = "+12125550199";
const TOKEN = "t".repeat(40);

function typedstream(text: string): Buffer {
  const t = Buffer.from(text, "utf8");
  const len = t.length < 0x80 ? Buffer.from([t.length]) : Buffer.concat([Buffer.from([0x81]), Buffer.from([t.length & 0xff, t.length >> 8])]);
  return Buffer.concat([Buffer.from("\x04\x0bstreamtyped\x81\xe8\x03\x84\x01@\x84\x84\x84\x12NSAttributedString\x00\x84\x84\x08NSObject\x00\x85\x92\x84\x84\x84\x08NSString\x01\x94\x84\x01+", "latin1"), len, t, Buffer.from([0x86, 0x84])]);
}

/** A chat.db with the tables and columns the relay reads. */
function fakeChatDb(): { path: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "chatdb-"));
  const path = join(dir, "chat.db");
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT, service TEXT);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, style INTEGER, chat_identifier TEXT);
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, handle_id INTEGER, service TEXT, date INTEGER,
      is_from_me INTEGER, item_type INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0, cache_has_attachments INTEGER DEFAULT 0, destination_caller_id TEXT);
    CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, filename TEXT, mime_type TEXT, transfer_name TEXT, total_bytes INTEGER);
    CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
    INSERT INTO handle VALUES (1, '${OWNER}', 'iMessage'), (2, '${STRANGER}', 'iMessage'), (3, '${OWNER}', 'SMS'), (4, 'Henry@Example.com', 'iMessage');
    INSERT INTO chat VALUES (1, 45, 'owner'), (2, 45, 'stranger'), (3, 43, 'group'), (4, 45, 'owner-sms'), (5, 45, 'owner-email');
    INSERT INTO chat_handle_join VALUES (1,1), (2,2), (3,1), (3,2), (4,3), (5,4);
  `);
  const msg = db.prepare("INSERT INTO message(ROWID, guid, text, attributedBody, handle_id, service, date, is_from_me, associated_message_type, cache_has_attachments, destination_caller_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)");
  const join_ = db.prepare("INSERT INTO chat_message_join VALUES(?, ?)");
  const add = (id: number, chat: number, handle: number, service: string, text: string | null, o: { body?: Buffer; mine?: number; assoc?: number; att?: number; dest?: string } = {}) => {
    msg.run(id, `g${id}`, text, o.body ?? null, handle, service, BigInt(Date.now() - 978_307_200_000) * 1_000_000n, o.mine ?? 0, o.assoc ?? 0, o.att ?? 0, o.dest ?? "mormo@icloud.com");
    join_.run(chat, id);
  };
  add(1, 1, 1, "iMessage", "hi mormo");                                 // ✓ owner
  add(2, 2, 2, "iMessage", "stranger danger");                          // ✗ not the owner
  add(3, 4, 3, "SMS", "spoofable sms");                                 // ✗ SMS
  add(4, 3, 1, "iMessage", "group msg");                                // ✗ group chat
  add(5, 1, 1, "iMessage", "my own outgoing", { mine: 1 });             // ✗ from this Mac
  add(6, 1, 1, "iMessage", "Loved “hi”", { assoc: 2000 });              // ✗ tapback
  add(7, 1, 1, "iMessage", null, { body: typedstream("only in attributedBody ".repeat(8)) }); // ✓ decoded
  add(8, 1, 1, "iMessage", "￼", { att: 1 });                       // ✓ photo
  add(9, 2, 2, "iMessage", "￼", { att: 1 });                       // ✗ stranger's photo
  add(10, 5, 4, "iMessage", "from my email handle");                    // ✓ email handle, case-insensitive
  add(11, 1, 1, "iMessage", "sent to my personal id", { dest: "henry@personal.com" }); // ✓ unless mormo_handles set
  writeFileSync(join(dir, "photo.png"), "PNGDATA");
  writeFileSync(join(dir, "secret.png"), "STRANGER");
  db.exec(`INSERT INTO attachment VALUES (1, '${join(dir, "photo.png")}', 'image/png', 'photo.png', 7), (2, '${join(dir, "secret.png")}', 'image/png', 'secret.png', 8);
    INSERT INTO message_attachment_join VALUES (8, 1), (9, 2);`);
  db.close();
  return { path, dir };
}

test("relay chat.db filter: only 1:1 iMessage from the owner", () => {
  const { path } = fakeChatDb();
  const chat = new ChatDb({ path, ownerHandles: [OWNER, "henry@example.com"] });
  const got = chat.since(0);
  assert.deepEqual(got.map((m) => m.rowid), [1, 7, 8, 10, 11]);
  assert.equal(got[1]!.text, "only in attributedBody ".repeat(8).trim());
  assert.equal(got[2]!.text, "", "attachment placeholder stripped");
  assert.deepEqual(got[2]!.attachments.map((a) => a.name), ["photo.png"]);
  assert.ok(chat.attachmentPath(1), "owner's attachment is served");
  assert.equal(chat.attachmentPath(2), undefined, "a stranger's attachment is not");
  assert.equal(chat.head(), 11);
  assert.deepEqual(chat.since(8).map((m) => m.rowid), [10, 11]);

  const strict = new ChatDb({ path, ownerHandles: [OWNER], mormoHandles: ["Mormo@iCloud.com"] });
  assert.deepEqual(strict.since(0).map((m) => m.rowid), [1, 7, 8], "only messages addressed to Mormo's Apple ID");

  assert.equal(decodeAttributedBody(null), "");
  assert.equal(decodeAttributedBody(Buffer.from("garbage")), "");
  assert.equal(normalizeHandle("(646) 555-0100"), OWNER);
  assert.equal(normalizeHandle(" Henry@Example.com "), "henry@example.com");
  assert.ok(Math.abs(got[0]!.at - Date.now()) < 60_000, "Apple nanosecond dates convert");
  assert.equal(appleDate(0), Date.UTC(2001, 0, 1));
});

test("relay API + iMessage channel end to end", async () => {
  const { path, dir } = fakeChatDb();
  const runs: string[][] = [];
  const sender = new Sender(OWNER, async (_f, a) => void runs.push(a), join(dir, "stage"));
  const chat = new ChatDb({ path, ownerHandles: [OWNER] });
  const server = createRelayServer({ chat, sender, token: TOKEN, allowedPeers: ["127.0.0.1"], pollMs: 50, convertHeic: async () => Buffer.from("JPEG") });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${base}/health`)).status, 401);
    assert.equal((await fetch(`${base}/health`, { headers: { Authorization: "Bearer wrong" } })).status, 401);
    const auth = { Authorization: `Bearer ${TOKEN}` };
    assert.deepEqual(await (await fetch(`${base}/health`, { headers: auth })).json(), { ok: true, head: 11 });
    assert.equal((await fetch(`${base}/attachments/2`, { headers: auth })).status, 404, "stranger's attachment");
    assert.equal(await (await fetch(`${base}/attachments/1`, { headers: auth })).text(), "PNGDATA");

    // The channel: starts from a stored cursor, downloads attachments, advances the cursor.
    let cursor: number | undefined = 0;
    const ch = new IMessageChannel({ relayUrl: base, token: TOKEN, ownerHandles: [OWNER], attachmentsDir: join(dir, "in"), cursor: { get: () => cursor, set: (r) => (cursor = r) } });
    const got: InboundMessage[] = [];
    await ch.start((m) => got.push(m));
    for (let i = 0; i < 100 && got.length < 4; i++) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(got.map((m) => m.ref), ["imessage:1", "imessage:7", "imessage:8", "imessage:11"]);
    assert.equal(readFileSync(got[2]!.attachments![0]!.path, "utf8"), "PNGDATA");
    assert.equal(cursor, 11);

    const out = join(dir, "0123456789ab-chart.png");
    writeFileSync(out, "CHART");
    await ch.send("here's the chart", [out]);
    assert.equal(runs.length, 1);
    const args = runs[0]!;
    // Recipient and text are argv after the script, never part of it.
    const script = args.filter((_, i) => args[i - 1] === "-e").join("\n");
    assert.ok(!script.includes("here's the chart") && !script.includes(OWNER));
    const tail = args.slice(args.lastIndexOf("-e") + 2);
    assert.equal(tail[0], OWNER);
    assert.equal(tail[1], "here's the chart");
    assert.match(tail[2]!, /0-chart\.png$/);
    assert.ok(existsSync(tail[2]!));
    await ch.stop();
  } finally {
    server.closeAllConnections();
    server.close();
  }

  // A peer that isn't on the allowlist gets nothing, not even a 401.
  const locked = createRelayServer({ chat, sender, token: TOKEN, allowedPeers: ["100.100.100.100"] });
  await new Promise<void>((r) => locked.listen(0, "127.0.0.1", r));
  await assert.rejects(fetch(`http://127.0.0.1:${(locked.address() as AddressInfo).port}/health`, { headers: { Authorization: `Bearer ${TOKEN}` } }));
  locked.close();

  assert.ok(!acceptRelayEvent({ rowid: 1, handle: OWNER, service: "SMS", text: "x", at: 0, attachments: [] }, [OWNER]), "channel re-checks the service");
  assert.ok(!acceptRelayEvent({ rowid: 1, handle: STRANGER, service: "iMessage", text: "x", at: 0, attachments: [] }, [OWNER]));
  assert.throws(() => new IMessageChannel({ relayUrl: "http://example.com:8788", token: TOKEN, ownerHandles: [OWNER], attachmentsDir: dir, cursor: { get: () => 0, set: () => {} } }), /tailnet/);
  assert.throws(() => createRelayServer({ chat, sender, token: "short", allowedPeers: [] }), /32/);
});

test("multi-channel: replies follow the owner, fall back when one fails", async () => {
  const log: string[] = [];
  const fake = (name: string, fail = () => false) => {
    let on: ((m: InboundMessage) => void) | undefined;
    const c: Channel & { push: (t: string) => void } = {
      name,
      start: async (f) => void (on = f),
      send: async (t) => {
        if (fail()) throw new Error("down");
        log.push(`${name}:${t}`);
      },
      stop: async () => {},
      push: (t) => on!({ text: t, ref: t, receivedAt: 0 }),
    };
    return c;
  };
  let imDown = false;
  const im = fake("imessage", () => imDown);
  const sig = fake("signal");
  const m = new MultiChannel([im, sig]);
  const inbound: string[] = [];
  await m.start((x) => inbound.push(x.text));
  await m.send("a");
  sig.push("from signal");
  await m.send("b");
  im.push("from imessage");
  imDown = true;
  await m.send("c");
  assert.deepEqual(inbound, ["from signal", "from imessage"]);
  assert.deepEqual(log, ["imessage:a", "signal:b", "signal:c"]);
  assert.equal(m.name, "imessage+signal");
});
