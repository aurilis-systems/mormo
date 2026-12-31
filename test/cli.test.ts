import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { openDb } from "../src/db.js";
import { Jobs, TurnTracker } from "../src/live.js";
import { Ops } from "../src/ops.js";
import { Actions, parseReply, replyCode } from "../src/agent/actions.js";
import { approvalsView, CliServer, groupId, latestFleet, MASK, maskCodes, type CliDeps } from "../src/cli.js";
import type { LogLine } from "../src/log.js";
import { formatTime } from "../src/time.js";

// The owner's one format, sent beside every raw time; the Go client prints it as is.
const FORMAT = /^\d{4}-\d\d-\d\d \d\d:\d\d UTC \(\d\d:\d\d(\[[-+]1\])? Los Angeles, local\)$/;

const GID = userInfo().gid;

// Closed after every test, passed or failed: an open server or socket keeps the file running forever.
const open: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of open.splice(0).reverse()) await close();
});

function setup(over: Partial<CliDeps> = {}) {
  const home = mkdtempSync(join(tmpdir(), "mormo-cli-"));
  const db = openDb(home);
  const actions = new Actions(db);
  const logs: LogLine[] = [];
  const said: string[] = [];
  const ops = new Ops({
    db,
    tz: "UTC",
    baseUrl: "https://mormo.example",
    started: Date.now() - 3600_000,
    version: () => "version 0.1.0",
    mode: () => ({ mode: "travel", model: "claude-sonnet-5-5", speed: "standard", until: Date.now() + 3600_000 }),
    live: new TurnTracker(),
    pending: (now) => actions.pending(now),
    jobs: new Jobs(),
    logs: () => logs,
  });
  const deps: CliDeps = {
    socket: join(home, "cli.sock"),
    group: "mormo-cli",
    ops,
    tz: "America/Los_Angeles",
    fleet: () => latestFleet(db),
    pending: (now) => actions.pending(now),
    logs: () => logs,
    say: async (t) => void said.push(t),
    groupId: () => GID,
    followMs: 20,
    ...over,
  };
  const server = new CliServer(deps);
  open.push(() => server.stop());
  return { home, db, actions, logs, said, deps, server };
}

/** A client: every line the server sent, raw, and a way to wait for one. */
function client(path: string) {
  const sock = connect(path);
  open.push(() => sock.destroy());
  const raw: string[] = [];
  const msgs: Record<string, unknown>[] = [];
  const waiters: [(m: Record<string, unknown>) => boolean, (m: Record<string, unknown>) => void][] = [];
  let buf = "";
  sock.setEncoding("utf8");
  sock.on("data", (d: string) => {
    buf += d;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      raw.push(line);
      const m = JSON.parse(line) as Record<string, unknown>;
      msgs.push(m);
      for (const w of [...waiters]) if (w[0](m)) (waiters.splice(waiters.indexOf(w), 1), w[1](m));
    }
  });
  const until = (pred: (m: Record<string, unknown>) => boolean) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const hit = msgs.find(pred);
      if (hit) return resolve(hit);
      const t = setTimeout(() => reject(new Error(`timed out; got ${raw.join(" | ")}`)), 2000);
      waiters.push([pred, (m) => (clearTimeout(t), resolve(m))]);
    });
  return {
    raw,
    msgs,
    send: (req: unknown) => sock.write(JSON.stringify(req) + "\n"),
    until,
    type: (t: string) => until((m) => m.type === t),
    close: () => sock.destroy(),
    ready: new Promise<void>((r, j) => (sock.once("connect", () => r()), sock.once("error", j))),
  };
}

test("maskCodes takes out open codes anywhere and anything in a code's shape", () => {
  const out = maskCodes(`🔐 Needs your OK (code K7RA)\nReply "yes K7RA". Or: k7ra, or "no TX4M" for the old one. KPA3, expires soon.`, ["K7RA", "KPA3"]);
  assert.ok(!/K7RA|k7ra|TX4M|KPA3/.test(out), out);
  assert.ok(out.includes(MASK));
  // Ordinary words stay.
  assert.equal(maskCodes("ok see you next YEAR", ["K7RA"]), "ok see you next YEAR");
});

test("groupId reads /etc/group's format", () => {
  const f = join(mkdtempSync(join(tmpdir(), "mormo-cli-")), "group");
  writeFileSync(f, "root:x:0:\nmormo-cli:x:998:owner,mormo\n");
  assert.equal(groupId("mormo-cli", f), 998);
  assert.equal(groupId("nope", f), undefined);
});

test("the socket is mode 0660 and the configured group, or not served at all", async () => {
  const { server, deps } = setup();
  await server.start();
  const st = statSync(deps.socket);
  assert.ok(st.isSocket());
  assert.equal(st.mode & 0o777, 0o660);
  assert.equal(st.gid, GID);
  await server.stop();

  // A group that doesn't exist: refused, and no socket is left behind.
  const s2 = setup({ groupId: () => undefined });
  await assert.rejects(s2.server.start(), /group mormo-cli doesn't exist/);
  assert.ok(!existsSync(s2.deps.socket));

  // A group Mormo's user isn't in can't be set: refused, and no socket is left behind.
  if (userInfo().uid !== 0) {
    const s3 = setup({ groupId: () => 0 });
    await assert.rejects(s3.server.start(), /is Mormo's user in it/);
    assert.ok(!existsSync(s3.deps.socket));
  }

  // Something that isn't a socket at the path is left alone.
  const s4 = setup();
  writeFileSync(s4.deps.socket, "keep me");
  await assert.rejects(s4.server.start(), /isn't a socket/);
  assert.equal(readFileSync(s4.deps.socket, "utf8"), "keep me");
});

test("status summarises uptime, version, mode, fleet, builds, approvals and spend", async () => {
  const { server, deps, db, actions } = setup();
  const now = Date.now();
  db.prepare("INSERT INTO fleet_checks(target, at, status, latency_ms, detail) VALUES(?, ?, ?, NULL, '')").run("box", now - 600_000, "down");
  db.prepare("INSERT INTO fleet_checks(target, at, status, latency_ms, detail) VALUES(?, ?, ?, NULL, '')").run("box", now, "up");
  db.prepare("INSERT INTO fleet_checks(target, at, status, latency_ms, detail) VALUES(?, ?, ?, NULL, '')").run("erigon", now, "degraded");
  db.prepare("INSERT INTO usage(at, kind, model, speed, input, cache_write, cache_read, output, searches, cost) VALUES(?, 'owner', 'm', 'standard', 1, 0, 0, 1, 0, 1.25)").run(now);
  actions.create("mail_send", { to: "a@example.com" }, "Send a mail", now);
  await server.start();
  const c = client(deps.socket);
  await c.ready;
  c.send({ cmd: "status" });
  const d = (await c.type("result")).data as Record<string, any>;
  assert.equal(d.version, "version 0.1.0");
  assert.ok(d.uptime_ms >= 3600_000);
  assert.equal(d.mode.mode, "travel");
  assert.ok(d.mode.until > now);
  assert.equal(d.mode.until_text, formatTime(d.mode.until, "America/Los_Angeles"));
  assert.match(d.mode.until_text, FORMAT);
  assert.deepEqual([d.fleet.up, d.fleet.degraded, d.fleet.down], [1, 1, 0]);
  assert.deepEqual(d.fleet.not_up, [{ target: "erigon", status: "degraded" }]);
  assert.equal(d.pending_approvals, 1);
  assert.equal(d.spend_today_usd, 1.25);
  assert.deepEqual(d.builds, { running: [], recent: [] });
  c.close();
  await server.stop();
});

test("approvals list batch, items and expiry, never the code", async () => {
  const { server, deps, actions } = setup();
  const now = Date.now();
  const code = actions.create("mail_send", { to: "a@example.com" }, "Send the invoice", now);
  actions.create("calendar_create", { title: "Dinner" }, `Add dinner (code ${code})`, now, { batch: code });
  await server.start();
  const c = client(deps.socket);
  await c.ready;
  c.send({ cmd: "approvals" });
  const d = (await c.type("result")).data as Record<string, unknown>[];
  assert.equal(d.length, 2);
  assert.deepEqual(d.map((a) => [a.item, a.of]), [[1, 2], [2, 2]]);
  assert.ok(d.every((a) => typeof a.batch === "number" && typeof a.expires_at === "number"));
  assert.ok(d.every((a) => a.expires_text === formatTime(a.expires_at as number, "America/Los_Angeles")));
  assert.ok(!c.raw.join("\n").includes(code));
  assert.ok(!JSON.stringify(approvalsView(actions.pending(now), "UTC")).includes(code));
  c.close();
  await server.stop();
});

test("tasks and reminders are read-only lists without task results", async () => {
  const { server, deps, db } = setup();
  const now = Date.now();
  db.prepare("INSERT INTO tasks(kind, title, spec, schedule, next_run, last_run, last_result, created_at) VALUES('agent', 'Watch prices', '{}', 'every:60', ?, ?, 'Your bank wrote: account 99 overdrawn', ?)").run(now + 600_000, now - 60_000, now);
  db.prepare("INSERT INTO reminders(text, due_at, repeat, created_at) VALUES('call the bank', ?, NULL, ?)").run(now + 3600_000, now);
  await server.start();
  const c = client(deps.socket);
  await c.ready;
  c.send({ cmd: "tasks" });
  const t = (await c.type("result")).data as Record<string, unknown>[];
  assert.equal(t[0]!.title, "Watch prices");
  assert.equal(t[0]!.result, "sent you a message");
  assert.equal(t[0]!.next_run_text, formatTime(now + 600_000, "America/Los_Angeles"));
  assert.equal(t[0]!.last_run_text, formatTime(now - 60_000, "America/Los_Angeles"));
  assert.ok(!c.raw.join("\n").includes("overdrawn"));
  c.close();
  const c2 = client(deps.socket);
  await c2.ready;
  c2.send({ cmd: "reminders" });
  const r = (await c2.type("result")).data as Record<string, unknown>[];
  assert.equal(r[0]!.text, "call the bank");
  assert.match(String(r[0]!.due_text), FORMAT);
  assert.equal(r[0]!.due_text, formatTime(r[0]!.due_at as number, "America/Los_Angeles"));
  c2.close();
  await server.stop();
});

test("logs are the ops page's redacted tail, and -f follows new lines", async () => {
  const { server, deps, logs } = setup();
  const line = (msg: string, fields?: Record<string, unknown>): LogLine => ({ t: new Date().toISOString(), level: "info", msg, ...(fields ? { fields } : {}) });
  logs.push(line("mail: sent", { to: "alice@example.com", error: "token=sk-ant-abc123def456ghi789" }), line("tick"), line("tick"));
  await server.start();
  const c = client(deps.socket);
  await c.ready;
  c.send({ cmd: "logs", n: 2 });
  await c.type("done");
  const tail = c.msgs.filter((m) => m.type === "log").map((m) => m.line as { t: string; t_text: string });
  assert.equal(tail.length, 2);
  for (const l of tail) assert.equal(l.t_text, formatTime(Date.parse(l.t), "America/Los_Angeles"));
  c.close();

  const f = client(deps.socket);
  await f.ready;
  f.send({ cmd: "logs", n: 5, follow: true });
  await f.until((m) => m.type === "log" && (m.line as { msg: string }).msg === "tick");
  logs.push(line("later", { to: "bob@example.com" }));
  const later = await f.until((m) => m.type === "log" && (m.line as { msg: string }).msg === "later");
  assert.deepEqual((later.line as { fields: unknown }).fields, [["to", "[redacted]"]]);
  const all = f.raw.join("\n");
  assert.ok(!/alice@|bob@|sk-ant/.test(all), all);
  f.close();
  await server.stop();
});

test("chat: messages go to the handler, Mormo's messages arrive inline with codes masked", async () => {
  const { server, deps, said, actions } = setup();
  await server.start();
  const c = client(deps.socket);
  await c.ready;
  c.send({ cmd: "chat" });
  await c.type("ready");
  assert.ok(server.attached());
  c.send({ cmd: "say", text: "what's on tomorrow?" });
  await c.type("done");
  assert.deepEqual(said, ["what's on tomorrow?"]);
  const code = actions.create("mail_send", { to: "a@example.com" }, "Send it", Date.now());
  server.deliver(`🔐 Needs your OK (code ${code})\nReply "yes ${code}" to send it.`);
  server.deliver("Here's a chart.", 1);
  await c.until((m) => m.type === "message" && String(m.text).includes("chart"));
  assert.ok(!c.raw.join("\n").includes(code));
  assert.ok(c.msgs.some((m) => String(m.text).includes("1 file sent to your phone")));
  c.close();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(!server.attached());
  await server.stop();
});

test("approve and deny pass the owner's typed code through as a chat reply", async () => {
  const { server, deps, said } = setup();
  await server.start();
  const c = client(deps.socket);
  await c.ready;
  c.send({ cmd: "approve", code: "k7ra", pick: "except 2" });
  await c.type("done");
  c.send({ cmd: "deny", code: "TX4M" });
  await c.until((m) => m.type === "done" && said.length === 2);
  assert.deepEqual(said, ["yes K7RA except 2", "no TX4M"]);
  // Without a well-formed code nothing is passed on.
  c.send({ cmd: "approve" });
  c.send({ cmd: "approve", code: "K7RA; rm" });
  c.send({ cmd: "approve", code: "K7RA", pick: "and also send money" });
  c.send({ cmd: "deny", code: "12" });
  await c.until(() => c.msgs.filter((m) => m.type === "error").length === 4);
  assert.equal(said.length, 2);
  c.close();
  await server.stop();
});

test("approvals still need the code: a bare yes from the CLI approves nothing", async () => {
  const now = Date.now();
  const { deps, actions } = setup();
  const code = actions.create("mail_send", { to: "a@example.com" }, "Send it", now);
  // The last message carried exactly this one code: on a phone channel a bare yes would answer it.
  const last = { at: now, codes: [code] };
  const approved: string[] = [];
  // As main.ts's handle(): parseReply, then replyCode with bare replies off for the CLI.
  deps.say = async (text) => {
    const reply = parseReply(text, actions.pending(Date.now()).map((a) => a.code));
    if (reply?.verdict !== "approve") return;
    const c = replyCode(reply, last, Date.now(), false);
    if (c && actions.pending(Date.now()).some((a) => a.code === c)) approved.push(c);
  };
  assert.equal(replyCode({}, last, now, true), code);
  assert.equal(replyCode({}, last, now, false), undefined);
  const s = new CliServer(deps);
  await s.start();
  const c = client(deps.socket);
  await c.ready;
  for (const text of ["yes", "ok", "approve", "yes please"]) {
    c.send({ cmd: "say", text });
    await c.until(() => c.msgs.filter((m) => m.type === "done").length === ["yes", "ok", "approve", "yes please"].indexOf(text) + 1);
  }
  assert.deepEqual(approved, []);
  c.send({ cmd: "approve", code });
  await c.until(() => c.msgs.filter((m) => m.type === "done").length === 5);
  assert.deepEqual(approved, [code]);
  c.close();
  await s.stop();
});

test("bad requests get an error, not a crash", async () => {
  const { server, deps } = setup();
  await server.start();
  const c = client(deps.socket);
  await c.ready;
  c.send("not json");
  c.send({ cmd: "rm -rf" });
  c.send({ cmd: "say", text: "x".repeat(9000) });
  await c.until(() => c.msgs.filter((m) => m.type === "error").length === 3);
  c.close();
  await server.stop();
});
