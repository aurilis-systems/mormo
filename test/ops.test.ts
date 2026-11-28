import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { createServer } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import { kvSet, openDb } from "../src/db.js";
import { Pages } from "../src/pages.js";
import { Jobs, TurnTracker } from "../src/live.js";
import { logTail, Ops, opsLink, privateRequest, redactLog, scrub, type OpsDeps } from "../src/ops.js";
import { log, recentLogs, type LogLine } from "../src/log.js";
import { logLegal } from "../src/agent/legal.js";
import { toolByName } from "../src/tools/index.js";
import { UI_CSS } from "../src/ui/index.js";
import type { Config } from "../src/config.js";
import type { ToolCtx } from "../src/tools/types.js";

const BASE = "https://mormo.example";

function setup(over: Partial<OpsDeps> = {}, port = 0) {
  const home = mkdtempSync(join(tmpdir(), "mormo-ops-"));
  const db = openDb(home);
  const cfg = { home, timezone: "UTC", pages: { listen_host: "127.0.0.1", listen_port: port, base_url: BASE } } as unknown as Config;
  const pages = new Pages(cfg, () => ({}), undefined, new Map());
  const jobs = new Jobs();
  const live = new TurnTracker();
  const deps: OpsDeps = {
    db,
    tz: "UTC",
    baseUrl: BASE,
    started: Date.now() - 3600_000,
    version: () => "version 0.1.0",
    mode: () => ({ mode: "standard", model: "claude-sonnet-5-5", speed: "standard", until: null }),
    live,
    pending: () => [],
    jobs,
    logs: () => [],
    ...over,
  };
  const ops = new Ops(deps);
  const route = ops.route(pages);
  const get = async (url: string, req: { remote?: string; headers?: Record<string, string> } = {}) => {
    const res = { status: 0, body: "", headers: {} as Record<string, string>, writeHead(s: number, h: Record<string, string>) { this.status = s; this.headers = h; return this; }, end(b = "") { this.body = b; return this; } };
    const r = { socket: { remoteAddress: req.remote ?? "100.101.102.103" }, headers: req.headers ?? { host: "mormo.example" } } as unknown as IncomingMessage;
    await route(r, res as unknown as ServerResponse, new URL(url, BASE), { "Content-Security-Policy": "default" });
    return res;
  };
  return { db, cfg, pages, ops, jobs, live, get, signed: () => new URL(opsLink(pages)).search };
}

const peer = (remote: string, headers: Record<string, string | string[]>) => ({ socket: { remoteAddress: remote }, headers }) as unknown as IncomingMessage;

test("ops: served only to tailnet peers asking for the private host", () => {
  assert.ok(privateRequest(peer("100.101.102.103", { host: "mormo.example" }), BASE));
  assert.ok(privateRequest(peer("127.0.0.1", { host: "mormo.example:443" }), BASE));
  // Straight to the pages server's tailnet address works too.
  assert.ok(privateRequest(peer("100.101.102.103", { host: "100.64.0.10:8787" }), BASE));
  // A public peer, a public name, or a request forwarded for someone off the tailnet: refused.
  assert.ok(!privateRequest(peer("203.0.113.9", { host: "mormo.example" }), BASE));
  assert.ok(!privateRequest(peer("100.101.102.103", { host: "public-mormo.pasiphae.io" }), BASE));
  assert.ok(!privateRequest(peer("100.101.102.103", { host: "share.pasiphae.io" }), BASE));
  assert.ok(!privateRequest(peer("100.101.102.103", { host: "mormo.example", "x-forwarded-host": "public-mormo.pasiphae.io" }), BASE));
  assert.ok(!privateRequest(peer("127.0.0.1", { host: "mormo.example", "x-forwarded-for": "100.64.0.2, 198.51.100.7" }), BASE));
  assert.ok(!privateRequest(peer("127.0.0.1", { host: "mormo.example", "cf-connecting-ip": "100.64.0.2" }), BASE));
  assert.ok(!privateRequest(peer("127.0.0.1", { host: "mormo.example", "cf-ray": "abc" }), BASE));
  assert.ok(!privateRequest(peer("127.0.0.1", {}), BASE), "no Host at all");
  assert.ok(privateRequest(peer("127.0.0.1", { host: "mormo.example", "x-forwarded-for": "100.64.0.2" }), BASE), "forwarded for a tailnet peer is fine");
});

test("ops route: refused on public hosts, needs the signed link, serves the page", async () => {
  const { get, signed } = setup();
  assert.equal((await get(`/ops${signed()}`, { headers: { host: "public-mormo.pasiphae.io" } })).status, 403);
  assert.equal((await get(`/ops${signed()}`, { remote: "198.51.100.7" })).status, 403);
  assert.equal((await get(`/ops${signed()}`, { headers: { host: "mormo.example", "cf-connecting-ip": "198.51.100.7" } })).status, 403);
  assert.equal((await get("/ops")).status, 404);
  assert.equal((await get("/ops?k=AAAAAAAAAAAAAAAAAAAAAA")).status, 404);
  assert.equal((await get(`/opsx${signed()}`)).status, 404);
  const ok = await get(`/ops${signed()}`);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers["Content-Security-Policy"], "default", "the pages server's script-free CSP is kept");
  assert.match(ok.body, /<title>Mormo ops<\/title>/);
  assert.match(ok.body, /<meta http-equiv="refresh" content="5">/);
  assert.doesNotMatch(ok.body, /<script/i);
  const paused = await get(`/ops${signed()}&refresh=0`);
  assert.doesNotMatch(paused.body, /http-equiv="refresh"/);
});

test("ops route through the real pages server: public Host refused, private Host served", async () => {
  const port = await new Promise<number>((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });
  const { pages, ops } = setup({}, port);
  pages.route("/ops", ops.route(pages));
  pages.start();
  try {
    await new Promise((r) => setTimeout(r, 100));
    const path = `/ops${new URL(opsLink(pages)).search}`;
    const fetchWith = (host: string) =>
      new Promise<number>((resolve, reject) => {
        request({ host: "127.0.0.1", port, path, headers: { host } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        })
          .on("error", reject)
          .end();
      });
    assert.equal(await fetchWith("public-mormo.pasiphae.io"), 403);
    assert.equal(await fetchWith("mormo.example"), 200);
  } finally {
    pages.stop();
  }
});

test("log redaction: secrets, contents and codes never reach the page", () => {
  const line: LogLine = {
    t: "2026-11-24T12:00:00.000Z",
    level: "error",
    msg: "approval: failed for henry@pasiphae.io with (code ACDE) at https://x.example/cb?key=abc123SECRET&ok=1",
    fields: {
      tool: "mail_send",
      ms: 412,
      ok: false,
      text: "Hi Alice, the door code is 4471",
      subject: "Your statement",
      body: "Dear customer…",
      code: "ACDE",
      input: { to: "alice@example.com" },
      error: "401 Unauthorized: Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 rejected for +1 415 555 0134; token=deadbeef",
    },
  };
  const r = redactLog(line);
  const all = `${r.msg} ${r.fields.map(([k, v]) => `${k}=${v}`).join(" ")}`;
  for (const leak of ["henry@pasiphae.io", "ACDE", "abc123SECRET", "door code", "4471", "statement", "Dear customer", "alice@example.com", "sk-ant", "abcdefghijklmnopqrstuvwxyz0123456789", "555 0134", "deadbeef"])
    assert.ok(!all.includes(leak), `leaked ${leak}: ${all}`);
  const f = Object.fromEntries(r.fields);
  assert.equal(f.tool, "mail_send");
  assert.equal(f.ms, "412");
  assert.equal(f.ok, "false");
  for (const k of ["text", "subject", "body", "code", "input"]) assert.equal(f[k], "[redacted]");
  assert.match(f.error!, /^401 Unauthorized: Bearer \[redacted\]/);
  assert.match(r.msg, /^approval: failed for \[email\] with \[approval code\]/);
});

test("scrub: keys, tokens and long numbers; ordinary words and paths stay", () => {
  assert.equal(scrub("GET /api?access_token=ya29.abc&x=1"), "GET /api?access_token=[redacted]&x=1");
  assert.equal(scrub("password: hunter2"), "password: [redacted]");
  assert.equal(scrub("-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----"), "[key]");
  assert.equal(scrub("card 4111 1111 1111 1111"), "card [number]");
  assert.equal(scrub("id 3f2a9c4b5d6e7f8091a2b3c4d5e6f708"), "id [redacted]");
  assert.equal(scrub("HTTP 503 from /var/lib/mormo-jobs/queue"), "HTTP 503 from /var/lib/mormo-jobs/queue");
  assert.equal(scrub("tool: ok"), "tool: ok");
});

test("log tail: newest 200, filtered by level, from the in-memory ring", () => {
  const lines: LogLine[] = Array.from({ length: 300 }, (_, i) => ({ t: `2026-11-24T12:00:${String(i % 60).padStart(2, "0")}.000Z`, level: i % 3 === 0 ? "warn" : "info", msg: `event ${i}` }));
  assert.equal(logTail(lines).length, 200);
  assert.equal(logTail(lines).at(-1)!.msg, "event 299");
  assert.ok(logTail(lines, "warn").every((l) => l.level === "warn"));
  assert.equal(logTail(lines, "error").length, 0);
  log.info("ops-test: marker", { tool: "x", text: "private words" });
  const last = recentLogs().at(-1)!;
  assert.equal(last.msg, "ops-test: marker");
  assert.deepEqual(redactLog(last).fields, [["tool", "x"], ["text", "[redacted]"]]);
});

test("ops page: shows the agent, jobs, tasks and approvals without content or codes", async () => {
  const { db, jobs, live, get, signed } = setup({
    pending: () => [{ code: "KMNP", tool: "mail_send", input: { body: "secret body" }, summary: "Send to bob@example.com (code KMNP)\nBody: secret body" }],
    logs: () => [{ t: "2026-11-24T12:00:00.000Z", level: "info", msg: "inbound", fields: { channel: "signal", chars: 42, text: "owner's words" } }],
  });
  const now = Date.now();
  db.prepare("INSERT INTO tasks(kind, title, spec, schedule, next_run, last_run, last_result, created_at) VALUES('agent', 'Watch prices', '{}', 'every:60', ?, ?, 'Your bank wrote: account 99 overdrawn', ?)").run(now + 600_000, now - 60_000, now);
  db.prepare("INSERT INTO task_runs(task_id, at, cause, cost) VALUES(1, ?, 'schedule', 0.25)").run(now - 60_000);
  db.prepare("INSERT INTO usage(at, kind, model, speed, input, cache_write, cache_read, output, searches, cost) VALUES(?, 'owner', 'm', 'standard', 1, 0, 0, 1, 0, 1.5)").run(now);
  jobs.define("triage", "Email triage", { next: () => now + 120_000 });
  await jobs.run("triage", async () => {
    throw new Error("imap down for carol@example.com");
  }).catch(() => {});
  const turn = live.turnStart("owner");
  const call = live.toolStart("calendar_list");
  live.toolEnd(live.toolStart("mail_search"), false);
  const body = (await get(`/ops${signed()}&level=debug`)).body;
  live.toolEnd(call, true);
  live.turnEnd(turn);
  const t = `<span title="[^"]+">`;
  assert.match(body, /owner turn, \d+s <b class="pill ok">running<\/b>/);
  assert.match(body, /<dt>tool now<\/dt><dd><code>calendar_list<\/code> for/);
  assert.match(body, new RegExp(`<code>mail_search</code></span><span class="m">\\d+ms ${t}\\d+s ago</span> <b class="pill bad">error</b>`));
  assert.match(body, /<dt>mode<\/dt><dd>standard <span class="meta">claude-sonnet-5-5, standard<\/span>/);
  // A loop is one row: name, "6s ago → in 2m" and its pill, and the error on a line of its own.
  assert.match(body, new RegExp(`<span class="t">Email triage</span><span class="m">${t}\\d+s ago</span> → ${t}in 2m</span> <b class="pill bad">erroring</b></span></span><span class="d err">${t}\\d+s ago</span>: imap down for \\[email\\]</span>`));
  assert.match(body, /<span class="t">Watch prices<\/span><span class="m"><span title="[^"]+">in 10m<\/span> · \$0\.25<\/span><\/span><span class="d">texted the owner · /);
  assert.match(body, /<b>\$1\.50<\/b><span>today<\/span>/);
  assert.match(body, /<td class="w">owner<\/td><td class="r">\$1\.50<\/td><td class="r">\$1\.50<\/td><td class="r">1<\/td>/);
  assert.match(body, /<span class="t">Send to \[email\] \[approval code\]<\/span><span class="m"><code>mail_send<\/code>/);
  assert.match(body, /channel=signal chars=42 text=\[redacted\]/);
  for (const leak of ["KMNP", "secret body", "bob@example.com", "overdrawn", "owner's words", "carol@example.com"]) assert.ok(!body.includes(leak), `leaked ${leak}`);
  // No bot installed: no panel.
  assert.doesNotMatch(body, /Trading bot/);
});

test("ops page: the legal check's last 20 non-allow results, scrubbed", async () => {
  const { db, get, signed } = setup();
  const now = Date.now();
  for (let i = 0; i < 25; i++) logLegal(db, now - (25 - i) * 60_000, "mail_send", "warn", `note ${i}`);
  logLegal(db, now, "owner_message", "block", "Impersonating bob@example.com to get his password.");
  const body = (await get(`/ops${signed()}`)).body;
  assert.match(body, /<h2 class="sec"><span class="n">\d\d<\/span>Legal check<\/h2>/);
  assert.match(body, /<code>owner_message<\/code><\/span><span class="m"><span title="[^"]+">\d+s ago<\/span> <b class="pill bad">block<\/b><\/span><\/span><span class="d wrap">Impersonating \[email\] to get his password\.<\/span>/);
  const rows = body.split("Legal check</h2>")[1]!.split("<h2")[0]!.match(/<li>/g)!.length;
  assert.equal(rows, 20);
  assert.ok(!body.includes("note 5<"), "older ones drop off");
  assert.ok(!body.includes("bob@example.com"));
});

test("ops page: on the design system, phone first, keeps refresh and auth", async () => {
  const { db, get, signed } = setup({ logs: () => [{ t: "2026-11-24T12:00:00.000Z", level: "info", msg: "inbound", fields: { channel: "signal" } }] });
  logLegal(db, Date.now(), "mail_send", "warn", "note");
  const body = (await get(`/ops${signed()}`)).body;
  assert.match(body, /<meta name="viewport" content="width=device-width,initial-scale=1/);
  assert.match(body, /<meta http-equiv="refresh" content="5">/);
  assert.ok(body.includes(UI_CSS), "the shared stylesheet, nothing of its own");
  assert.match(body, /<h2 class="sec"><span class="n">01<\/span>Agent<\/h2>/, "numbered mono section labels");
  assert.match(body, /<pre><span>12:00:00 info  inbound<\/span>/, "log tail in its own box");
  assert.doesNotMatch(body, /data-label|—/, "no per-cell labels, no empty dashes");
  assert.equal((await get(`/ops`)).status, 404, "still needs the signed link");
});

test("ops page: loops are one row each, no field labels, an error line only when erroring", async () => {
  const { jobs, get, signed } = setup();
  const now = Date.now();
  jobs.define("triage", "Email triage", { next: () => now + 120_000 });
  jobs.define("fresh", "Never run", { next: () => now + 10 * 3600_000 });
  jobs.define("fixed", "Recovered", { next: () => now + 60_000 });
  await jobs.run("triage", async () => {
    throw new Error("see https://example.com/a/very/long/unbroken/path");
  }).catch(() => {});
  await jobs.run("fixed", async () => {
    throw new Error("old trouble");
  }).catch(() => {});
  await new Promise((r) => setTimeout(r, 5)); // a clean run after the error, not in the same millisecond
  await jobs.run("fixed", async () => {});
  const body = (await get(`/ops${signed()}`)).body;
  const loops = body.split("Loops</h2>")[1]!.split("<h2")[0]!;
  assert.equal(loops.match(/<li>/g)!.length, 3, "one row per loop");
  assert.doesNotMatch(loops, /last run|next run|last error|state/i, "no label repeated on every row");
  assert.match(loops, /<span class="t">Never run<\/span><span class="m">→ <span title="[^"]+">in 10h<\/span> <b class="pill idle">idle<\/b><\/span><\/span><\/div>/, "never run: only the next time");
  assert.match(loops, /Recovered<\/span><span class="m"><span[^>]*>\d+s ago<\/span> → <span[^>]*>in 1m<\/span> <b class="pill idle">idle<\/b><\/span><\/span><\/div>/, "a recovered loop has no error line");
  assert.doesNotMatch(loops, /old trouble/);
  assert.equal(loops.match(/class="d err"/g)!.length, 1);
  assert.match(loops, /class="d err"><span[^>]*>\d+s ago<\/span>: see https:\/\/example\.com\/a\/very\/long\/unbroken\/path<\/span>/);
});

test("ops page: loads with every subsystem down, showing unknown", async () => {
  const boom = () => {
    throw new Error("down");
  };
  const { get, signed } = setup({
    mode: boom,
    pending: boom,
    jobs: { list: boom },
    selfEdit: { available: true, jobs: boom, result: boom, log: boom } as unknown as OpsDeps["selfEdit"],
    trading: boom,
    version: boom,
    logs: boom,
  });
  const res = await get(`/ops${signed()}`);
  assert.equal(res.status, 200);
  const unknowns = res.body.match(/unk">unknown/g)?.length ?? 0;
  assert.ok(unknowns >= 7, `expected sections marked unknown, got ${unknowns}`);
  assert.match(res.body, /Reminders<\/h2><p class="empty">no pending reminders/, "the sections that work still show");
});

test("ops page: trading panel only when a bot reports", async () => {
  const { get, signed } = setup({ trading: () => ({ state: "paused", equity_usd: 1020.5, pnl_usd: 20.5, position: "flat", loss_limit_headroom_usd: 80 }) });
  const body = (await get(`/ops${signed()}`)).body;
  assert.match(body, /Trading bot<\/h2><div class="stats"><div><b>\$1020\.50<\/b><span>equity<\/span><\/div><div><b>\$20\.50<\/b><span>p&#38;l<\/span><\/div><div><b>\$80\.00<\/b><span>loss headroom<\/span>/);
  assert.match(body, /<dt>state<\/dt><dd><b class="pill warn">paused<\/b>/);
  assert.doesNotMatch(body, /<dt>last trade/, "no trade yet: the field is left out");
});

test("ops page: self-edit builds with elapsed time and a scrubbed log tail", async () => {
  const started = Date.now() - 5 * 60_000;
  const se = {
    available: true,
    jobs: () => [
      { id: "25", title: "Ops page", status: "building" },
      { id: "24", title: "Older", status: "ready", ship: "shipped" },
    ],
    result: () => ({ id: "25", status: "building" as const, stage: "tests", started_at: Math.floor(started / 1000) }),
    log: (_id: string, name: string) => (name === "test" ? "ok 1 - first\nnot ok 2 - uses sk-ant-api03-zzzzzzzzzzzzzzzzzzzzzzzz1\n" : ""),
  } as unknown as OpsDeps["selfEdit"];
  const { get, signed } = setup({ selfEdit: se, changeLink: (id) => `${BASE}/changes/${id}?k=x`, changesIndex: () => `${BASE}/changes?k=y` });
  const body = (await get(`/ops${signed()}`)).body;
  assert.match(body, /<b>#25<\/b> Ops page<\/span><span class="m">tests 5m <b class="pill ok">building<\/b>/);
  assert.match(body, /not ok 2 - uses \[secret\]/);
  assert.match(body, /<a class="row" href="https:\/\/mormo\.example\/changes\/24\?k=x"><span class="l"><span class="t">#24 Older<\/span><span class="m"><b class="pill ok">shipped<\/b>/);
  assert.match(body, /href="https:\/\/mormo\.example\/changes\?k=y">all self-edits/, "links the full list");
});

test("ops page: a build the watcher timed out shows as timed out, not building", async () => {
  const se = {
    available: true,
    jobs: () => [{ id: "54", title: "Refactor", status: "building" }],
    result: () => ({ id: "54", status: "building" as const, stage: "tests", started_at: Math.floor((Date.now() - 2 * 3600_000) / 1000) }),
    log: () => "",
  } as unknown as OpsDeps["selfEdit"];
  const { db, get, signed } = setup({ selfEdit: se });
  kvSet(db, "selfedit.timed_out.54", String(Date.now()));
  const body = (await get(`/ops${signed()}`)).body;
  assert.match(body, /pill bad">timed out/);
  assert.doesNotMatch(body, /pill ok">building/);
});

test("jobs: erroring until a later run succeeds; running while in flight", async () => {
  let t = 1000;
  const jobs = new Jobs(() => t);
  jobs.define("followups", "Follow-ups refresher", { next: () => t + 60 });
  await jobs.run("followups", async () => Promise.reject(new Error("x"))).catch(() => {});
  assert.equal(jobs.list()[0]!.state, "erroring");
  jobs.start("followups");
  assert.equal(jobs.list()[0]!.state, "running");
  t = 2000;
  jobs.done("followups");
  const v = jobs.list()[0]!;
  assert.equal(v.state, "idle");
  assert.equal(v.next_run, 2060);
  assert.equal(v.last_error?.message, "x");
});

test("ops_link: returns the signed ops page URL", async () => {
  const { pages, db, cfg } = setup();
  const out = (await toolByName.get("ops_link")!.run({}, { cfg, db, pages, now: () => Date.now() } as unknown as ToolCtx)) as { url: string };
  const u = new URL(out.url);
  assert.equal(u.origin + u.pathname, `${BASE}/ops`);
  assert.ok(pages.checkSigned("/ops", u.searchParams.get("k")));
});

test("ops: the torrents section shows VPN, disk and jobs by id, and no section without the feature", async () => {
  const torrents = () => ({ vpn: "down", reason: "VPN interface wg0 isn't up", used_bytes: 5 * 1024 ** 3, quota_bytes: 100 * 1024 ** 3, jobs: [{ id: "abcde12345", state: "paused", pct: 42, total_bytes: 2 * 1024 ** 3, peers: 0, eta_s: null }] });
  const { get, signed } = setup({ torrents });
  const body = (await get(`/ops${signed()}`)).body;
  assert.match(body, /Torrents<\/h2><dl class="kv"><div><dt>vpn<\/dt><dd>VPN down <b class="pill bad">down<\/b><\/dd><\/div><div><dt>disk<\/dt><dd>5\.0 GB of 100\.0 GB<\/dd><\/div><\/dl>/);
  assert.match(body, /<p class="err">VPN interface wg0 isn&#39;t up<\/p>/);
  // A job is one row: id left, progress and its pill right; no ETA without one.
  assert.match(body, /<span class="t"><code>abcde12345<\/code><\/span><span class="m">42% 2\.0 GB 0 peers <b class="pill warn">paused<\/b><\/span>/);
  const none = setup();
  assert.doesNotMatch((await none.get(`/ops${none.signed()}`)).body, /Torrents/);
});
