import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { openDb } from "../src/db.js";
import type { Config } from "../src/config.js";
import { Secrets, SECRET_HEADERS, lastFour, redactCardNumbers, redactionNote } from "../src/secrets.js";
import { privatePeer } from "../src/pages.js";
import { DashChannel } from "../src/dash.js";
import { toolByName, TOOLS } from "../src/tools/index.js";
import type { ToolCtx } from "../src/tools/types.js";
import { Agent } from "../src/agent/agent.js";

const CARD = "4111 1111 1111 1111";
const CARD_DIGITS = "4111111111111111";
const PASSPORT = "X1234ZQ98";

function setup(now = () => Date.now()) {
  const home = mkdtempSync(join(tmpdir(), "mormo-secrets-"));
  const db = openDb(home);
  const secrets = new Secrets(db, home, "https://mormo.example", now);
  const sent: string[] = [];
  const cfg = { home, model: "test-model", timezone: "America/New_York", effort: "low", speed: "standard", session: { idle_hours: 6, max_messages: 400 }, pages: { base_url: "https://mormo.example" } } as unknown as Config;
  const ctx = {
    cfg,
    db,
    secrets,
    mail: new Map(),
    calendars: new Map(),
    sendToOwner: async (text: string) => void sent.push(text),
    now: () => Date.now(),
    turnKind: "owner",
  } as unknown as ToolCtx;
  return { home, db, secrets, sent, ctx };
}

/** Serve the secret routes on loopback, as the pages server does. */
async function serve(secrets: Secrets) {
  const server = createServer((req, res) => {
    void secrets.handle(req, res, new URL(req.url ?? "/", "http://x")).then((done) => done || res.writeHead(404).end());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const local = (url: string) => base + new URL(url).pathname;
  const post = (url: string, body = "") => fetch(local(url), { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded" } });
  return { server, local, post };
}

/** Every byte Mormo keeps on disk under its home (the database and its WAL included), except the key file. */
function diskBytes(home: string): string {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (n !== "secret-store-key") out.push(readFileSync(p).toString("latin1"));
    }
  };
  walk(home);
  return out.join("\n");
}

/** Capture everything the logger writes while fn runs. */
async function captureLogs<T>(fn: () => Promise<T>): Promise<{ out: T; logs: string }> {
  const lines: string[] = [];
  const o = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: string) => (lines.push(String(s)), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string) => (lines.push(String(s)), true)) as typeof process.stderr.write;
  try {
    return { out: await fn(), logs: lines.join("") };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
}

const linkIn = (text: string) => /https:\/\/mormo\.example\/s\/[A-Za-z0-9_-]{43}/.exec(text)?.[0];

test("secrets: values are encrypted at rest under a 0600 key outside the database", () => {
  const { home, db, secrets } = setup();
  const r = secrets.set("Amex", CARD);
  assert.deepEqual(r, { label: "amex", last4: "1111", replaced: false });
  assert.equal(secrets.get("amex"), CARD);
  assert.equal(statSync(join(home, "secrets", "secret-store-key")).mode & 0o777, 0o600);
  db.exec("PRAGMA wal_checkpoint(FULL)");
  const disk = diskBytes(home);
  assert.ok(!disk.includes(CARD) && !disk.includes(CARD_DIGITS), "no plaintext anywhere on disk");
  assert.ok(!disk.includes(readFileSync(join(home, "secrets", "secret-store-key"), "utf8")), "the key isn't in the database");

  // The label is bound to its ciphertext: moving a row to another label doesn't decrypt.
  secrets.set("visa", "4012888888881881");
  db.prepare("UPDATE secrets SET ciphertext = (SELECT ciphertext FROM secrets WHERE label = 'amex') WHERE label = 'visa'").run();
  assert.throws(() => secrets.get("visa"), (e: Error) => /couldn't be decrypted/.test(e.message) && !e.message.includes(CARD));

  // A new instance (a restart) reads the same key.
  assert.equal(new Secrets(db, home, "https://mormo.example").get("amex"), CARD);
});

test("secrets: the same label overwrites and the audit log records it; short values get no ending", () => {
  const { db, secrets } = setup();
  secrets.set("door", "482915");
  assert.equal(lastFour("482915"), null, "a 6-digit code's last 4 would give most of it away");
  assert.equal(secrets.list()[0]!.last4, null);
  const r = secrets.set("door", "771204");
  assert.equal(r.replaced, true);
  assert.equal(secrets.get("door"), "771204");
  const events = (db.prepare("SELECT event FROM secret_audit WHERE label = 'door' ORDER BY id").all() as { event: string }[]).map((e) => e.event);
  assert.deepEqual(events, ["set", "overwrite", "use"]);
});

test("secret_request_link: single-use tailnet form; the model gets the label and ending only", async () => {
  const { home, db, secrets, sent, ctx } = setup();
  const told: unknown[] = [];
  secrets.onStored = (label, last4, replaced) => told.push({ label, last4, replaced });
  const { server, local, post } = await serve(secrets);
  try {
    const out = await toolByName.get("secret_request_link")!.run({ label: "Amex" }, ctx);
    const url = linkIn(sent[0]!)!;
    assert.ok(url, "the owner got the link");
    assert.ok(!JSON.stringify(out).includes("/s/"), "the model never sees the link");

    // Opening the link only shows the form (a link preview can't burn it).
    const form = await fetch(local(url));
    assert.equal(form.status, 200);
    assert.match(await form.text(), /type="password"/);
    assert.equal(form.headers.get("cache-control"), SECRET_HEADERS["Cache-Control"]);
    assert.match(form.headers.get("content-security-policy")!, /form-action 'self'/);

    // An empty submit doesn't use the link up.
    assert.equal((await post(url, "value=")).status, 400);
    const ok = await post(url, `value=${encodeURIComponent(CARD)}`);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("cache-control")!, /no-store/);
    const okText = await ok.text();
    assert.ok(okText.includes("ending in 1111") && !okText.includes(CARD));
    assert.deepEqual(told, [{ label: "amex", last4: "1111", replaced: false }]);
    assert.equal(secrets.get("amex"), CARD);

    // Single use: a second submit is refused and changes nothing.
    const again = await post(url, "value=9999999999999995");
    assert.equal(again.status, 410);
    assert.equal(secrets.get("amex"), CARD);
    assert.equal((await fetch(local(url))).status, 410);

    const list = await toolByName.get("secret_list")!.run({}, ctx);
    assert.ok(!JSON.stringify(list).includes(CARD_DIGITS) && !JSON.stringify(list).includes(CARD));
    assert.equal((list as { last4: string }[])[0]!.last4, "1111");
    db.exec("PRAGMA wal_checkpoint(FULL)");
    assert.ok(!diskBytes(home).includes(CARD));
  } finally {
    server.close();
  }
});

test("secret links expire on time and refuse off-tailnet peers", async () => {
  let clock = Date.now();
  const { secrets } = setup(() => clock);
  secrets.set("passport", PASSPORT);
  const { server, local, post } = await serve(secrets);
  try {
    const set = secrets.requestLink("ktn");
    clock += 15 * 60_000 + 1;
    assert.equal((await fetch(local(set))).status, 410, "form link expired after 15 minutes");
    assert.equal((await post(set, "value=123456789")).status, 410);
    assert.equal(secrets.has("ktn"), false);

    const reveal = secrets.revealLink("passport");
    clock += 5 * 60_000 + 1;
    const late = await post(reveal);
    assert.equal(late.status, 410, "reveal link expired after 5 minutes, unopened");
    assert.ok(!(await late.text()).includes(PASSPORT));

    // Off-tailnet: refused before the token is even looked at.
    const fresh = secrets.revealLink("passport");
    const res = { status: 0, body: "", writeHead(s: number) { this.status = s; return this; }, end(b?: string) { this.body = b ?? ""; return this; } };
    const req = { socket: { remoteAddress: "203.0.113.9" }, method: "POST", resume() {} };
    await secrets.handle(req as unknown as IncomingMessage, res as unknown as ServerResponse, new URL(new URL(fresh).pathname, "http://x"));
    assert.equal(res.status, 403);
    assert.ok(!res.body.includes(PASSPORT));
    assert.equal((await post(fresh)).status, 200, "the refused request didn't burn the link");
  } finally {
    server.close();
  }
  for (const ip of ["100.64.0.1", "100.127.255.254", "127.0.0.1", "::1", "::ffff:100.100.1.2", "fd7a:115c:a1e0::1"]) assert.ok(privatePeer(ip), ip);
  for (const ip of ["100.128.0.1", "100.63.0.1", "203.0.113.9", "10.0.0.1", "::ffff:8.8.8.8", "2001:db8::1"]) assert.ok(!privatePeer(ip), ip);
});

test("secret_reveal and secret_delete need approval; the value never reaches the model, the conversation DB or the logs", async () => {
  process.env.ANTHROPIC_API_KEY ??= "test-key";
  const { home, db, secrets, sent, ctx } = setup();
  secrets.set("passport", PASSPORT);
  const agent = new Agent(ctx, "test system", TOOLS);
  // A scripted model: asks for a reveal, then for a delete, then replies.
  const script = [
    { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "secret_reveal", input: { label: "passport" } }] },
    { stop_reason: "end_turn", content: [{ type: "text", text: "Waiting on your OK." }] },
    { stop_reason: "end_turn", content: [{ type: "text", text: "Sent you the link." }] }, // the turn after the approval
    { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t2", name: "secret_delete", input: { label: "passport" } }] },
    { stop_reason: "end_turn", content: [{ type: "text", text: "Waiting on your OK." }] },
  ];
  const requests: unknown[] = [];
  (agent as unknown as { client: unknown }).client = {
    beta: {
      messages: {
        create: async (p: unknown) => {
          requests.push(JSON.parse(JSON.stringify(p)));
          const next = script.shift() ?? { stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] };
          return { ...next, model: "test-model", usage: { input_tokens: 1, output_tokens: 1 } };
        },
      },
    },
  };
  const { server, post } = await serve(secrets);
  try {
    const { logs } = await captureLogs(async () => {
      const r = await agent.ownerTurn("show me my passport number");
      assert.equal(r.notices.length, 1, "approval requested");
      assert.equal(sent.length, 0, "nothing sent before approval");
      const code = agent.actions.pending(Date.now())[0]!.code;
      await agent.approveAndContinue(code);
      const url = linkIn(sent[0]!)!;
      assert.ok(url && sent[0]!.includes("passport") && !sent[0]!.includes(PASSPORT), "Signal gets the label and link only");

      // The page shows the value once, then the link is burned.
      const first = await post(url);
      assert.equal(first.status, 200);
      assert.ok((await first.text()).includes(PASSPORT));
      assert.equal((await post(url)).status, 410);

      const r2 = await agent.ownerTurn("now delete it");
      assert.equal(r2.notices.length, 1);
      assert.equal(secrets.has("passport"), true, "not deleted before approval");
      await agent.approveAndContinue(agent.actions.pending(Date.now())[0]!.code);
      assert.equal(secrets.has("passport"), false);
    });
    assert.ok(!logs.includes(PASSPORT), "logs");
    const toModel = JSON.stringify(requests);
    assert.ok(!toModel.includes(PASSPORT), "nothing sent to the API holds the value");
    assert.ok(!toModel.includes("/s/"), "nor a live link");
    const conversation = JSON.stringify(db.prepare("SELECT content FROM messages").all());
    assert.ok(conversation.includes("link sent"));
    assert.ok(!conversation.includes(PASSPORT) && !conversation.includes("/s/"), "conversation DB");
    const auditLog = JSON.stringify(db.prepare("SELECT * FROM audit").all()) + JSON.stringify(db.prepare("SELECT * FROM pending_actions").all());
    assert.ok(!auditLog.includes(PASSPORT));
    // The activity log records both approvals by label, never the value or the one-time link.
    const activity = db.prepare("SELECT type, outcome, summary, links FROM activity ORDER BY id").all() as { type: string; outcome: string; summary: string; links: string }[];
    assert.deepEqual(activity.map((a) => [a.type, a.outcome]), [["secret_reveal", "completed"], ["secret_delete", "completed"]]);
    assert.ok(!JSON.stringify(activity).includes(PASSPORT) && !JSON.stringify(activity).includes("/s/"));
    const events = (db.prepare("SELECT event FROM secret_audit WHERE label = 'passport' ORDER BY id").all() as { event: string }[]).map((e) => e.event);
    assert.deepEqual(events, ["set", "reveal_link", "reveal", "delete"]);
    db.exec("PRAGMA wal_checkpoint(FULL)");
    assert.ok(!diskBytes(home).includes(PASSPORT));
  } finally {
    server.close();
  }
});

test("secret tools: reveal and request are owner-only; errors don't carry values", async () => {
  const { secrets, ctx } = setup();
  for (const n of ["secret_request_link", "secret_reveal", "secret_delete"]) assert.equal(toolByName.get(n)!.ownerOnly, true, n);
  assert.ok(toolByName.get("secret_reveal")!.confirm && !toolByName.get("secret_reveal")!.autoApproveWhenNoPrivateData && !toolByName.get("secret_reveal")!.needsApproval);
  assert.ok(toolByName.get("secret_delete")!.confirm && !toolByName.get("secret_delete")!.autoApproveWhenNoPrivateData && !toolByName.get("secret_delete")!.needsApproval);
  secrets.set("amex", CARD);
  const failing = { ...ctx, sendToOwner: async (t: string) => { throw new Error(`signal-cli rejected: ${t}`); } } as ToolCtx;
  await assert.rejects(toolByName.get("secret_reveal")!.run({ label: "amex" }, failing), (e: Error) => !e.message.includes("/s/") && !e.message.includes(CARD));
  assert.throws(() => secrets.set("bad/label", CARD), (e: Error) => !e.message.includes(CARD));
  assert.throws(() => secrets.set("ok", "x".repeat(1001)), (e: Error) => !e.message.includes("xxxx"));
});

test("redaction: Luhn-valid card numbers are cut to their last 4", () => {
  const r = redactCardNumbers(`my card is ${CARD}, exp 12/27`);
  assert.deepEqual(r.endings, ["1111"]);
  assert.equal(r.text, "my card is [card number ending 1111, redacted], exp 12/27");
  assert.deepEqual(redactCardNumbers("378282246310005 and 4012-8888-8888-1881").endings, ["0005", "1881"]);
  // A card followed by its expiry or CVV in the same run of digit groups is still found.
  const glued = redactCardNumbers(`${CARD} 12 27 123`);
  assert.deepEqual(glued.endings, ["1111"]);
  assert.ok(!glued.text.replace(/\D/g, "").includes(CARD_DIGITS));
  // Not cards: Luhn-invalid, too short, too long, dates and phone numbers.
  for (const s of ["4111 1111 1111 1112", "411111111111", "41111111111111111111", "2026-11-13", "+1 802 555 1234", "order 1234567890123"])
    assert.deepEqual(redactCardNumbers(s), { text: s, endings: [] }, s);
  assert.match(redactionNote(["1111"]), /secret_request_link/);
});

test("redaction: the dash chat log keeps only the last 4", async () => {
  const { home, db } = setup();
  const dash = new DashChannel(db, home);
  let got = "";
  await dash.start((m) => void (got = m.text));
  dash.receive(`card ${CARD}`);
  const stored = (db.prepare("SELECT text FROM dash_messages").get() as { text: string }).text;
  assert.equal(stored, "card [card number ending 1111, redacted]");
  assert.equal(got, `card ${CARD}`, "handed on in memory so main can redact it and tell the model");
  assert.equal(redactCardNumbers(got).endings[0], "1111");
});
