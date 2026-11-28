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
  assert.match(body, /owner turn/);
  assert.match(body, /<code>calendar_list<\/code> for/);
  assert.match(body, /<code>mail_search<\/code><\/td><td data-label="result"><b class="p p-error">error/);
  assert.match(body, /Mode: <b>standard<\/b>/);
  assert.match(body, /Email triage<\/td><td data-label="state"><b class="p p-erroring">erroring/);
  assert.match(body, /imap down for \[email\]/);
  assert.match(body, /Watch prices/);
  assert.match(body, /texted the owner/);
  assert.match(body, /\$0\.25/);
  assert.match(body, /Today <b>\$1\.50<\/b>: owner \$1\.50/);
  assert.match(body, /<code>mail_send<\/code><\/td><td class="w" data-label="summary">Send to \[email\] \[approval code\]/);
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
  assert.match(body, /<h2>Legal check<\/h2>/);
  assert.match(body, /<code>owner_message<\/code><\/td><td data-label="verdict"><b class="p p-block">block<\/b><\/td><td class="w" data-label="reason">Impersonating \[email\] to get his password\./);
  const rows = body.split("<h2>Legal check</h2>")[1]!.split("<h2>")[0]!.match(/<tr>/g)!.length - 1;
  assert.equal(rows, 20);
  assert.ok(!body.includes("note 5<"), "older ones drop off");
  assert.ok(!body.includes("bob@example.com"));
});

test("ops page: phone layout stacks tables, wraps logs, keeps refresh and auth", async () => {
  const { db, get, signed } = setup({ logs: () => [{ t: "2026-11-24T12:00:00.000Z", level: "info", msg: "inbound", fields: { channel: "signal" } }] });
  logLegal(db, Date.now(), "mail_send", "warn", "note");
  const res = await get(`/ops${signed()}`);
  const body = res.body;
  assert.match(body, /<meta name="viewport" content="width=device-width,initial-scale=1">/);
  assert.match(body, /-webkit-text-size-adjust:100%/);
  assert.match(body, new RegExp(`<meta http-equiv="refresh" content="5">`));
  // Every cell names its column, and the header row sits in a <thead> the phone CSS hides.
  assert.match(body, /<table><thead><tr><th>when<\/th><th>tool<\/th><th>verdict<\/th><th>reason<\/th><\/tr><\/thead><tbody><tr><td data-label="when">/);
  const cells = body.match(/<td[ >]/g)!.length;
  assert.equal(body.match(/<td(?: class="w")? data-label="[^"]+">/g)!.length, cells);
  const phone = body.match(/@media\(max-width:700px\)\{(.*?)\}\}/s)?.[1] ?? "";
  for (const rule of ["thead{display:none}", "td::before{content:attr(data-label)", "white-space:pre-wrap", "overflow-wrap:anywhere", "font-size:13px", "overflow-y:auto", "min-height:40px"]) assert.ok(phone.includes(rule), `phone CSS has ${rule}`);
  assert.match(body, /<pre><span class="l-info">/, "log tail in its own box");
  // The desktop rules are untouched: the stacking lives only inside the media query.
  assert.match(body, /table\{border-collapse:collapse;width:100%\}/);
  assert.equal((await get(`/ops`)).status, 404, "still needs the signed link");
});

test("ops page: pills and headers never wrap mid-word; only the free-text column wraps", async () => {
  const { db, jobs, get, signed } = setup();
  logLegal(db, Date.now(), "mail_send", "warn", "note");
  jobs.define("triage", "Email triage", { next: () => Date.now() + 120_000 });
  await jobs.run("triage", async () => {
    throw new Error("see https://example.com/a/very/long/unbroken/path");
  }).catch(() => {});
  const body = (await get(`/ops${signed()}`)).body;
  const css = body.match(/<style>(.*?)<\/style>/s)?.[1] ?? "";
  const desktop = css.split("@media")[0]!;
  assert.match(desktop, /td,th\{[^}]*white-space:nowrap;overflow-wrap:normal/, "cells and headers stay on one line");
  assert.match(desktop, /td\.w\{width:100%;white-space:normal;overflow-wrap:anywhere\}/, "the free-text cell takes the rest and wraps");
  assert.match(desktop, /\.p\{[^}]*white-space:nowrap;overflow-wrap:normal\}/, "pills never split");
  // On a phone rows stack and cell text wraps again, but pills (a class rule) and the labels stay whole.
  const phone = css.match(/@media\(max-width:700px\)\{(.*?)\}\}/s)?.[1] ?? "";
  assert.match(phone, /td\{[^}]*white-space:normal;overflow-wrap:anywhere\}/);
  assert.match(phone, /td::before\{[^}]*white-space:nowrap/);
  assert.doesNotMatch(phone, /\.p\{/, "nothing on the phone undoes the pill rule");
  // The last column is the wide one by default; the jobs table's is "last error".
  assert.match(body, /<td data-label="verdict"><b class="p p-warn">warn<\/b><\/td><td class="w" data-label="reason">note/);
  assert.match(body, /<th>state<\/th><th>last run<\/th><th>next run<\/th><th>last error<\/th>/);
  assert.match(body, /<td data-label="state"><b class="p p-erroring">erroring<\/b><\/td>.*?<td class="w" data-label="last error">/);
  assert.equal(body.match(/<td class="w"/g)!.length, body.match(/<tr><td/g)!.length, "one wide cell per row");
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
  const unknowns = res.body.match(/class="unk">unknown/g)?.length ?? 0;
  assert.ok(unknowns >= 7, `expected sections marked unknown, got ${unknowns}`);
  assert.match(res.body, /Pending reminders/, "the sections that work still show");
});

test("ops page: trading panel only when a bot reports", async () => {
  const { get, signed } = setup({ trading: () => ({ state: "paused", equity_usd: 1020.5, pnl_usd: 20.5, position: "flat", loss_limit_headroom_usd: 80 }) });
  const body = (await get(`/ops${signed()}`)).body;
  assert.match(body, /<h2>Trading bot<\/h2><p><b class="p p-paused">paused<\/b> equity \$1020\.50, P&amp;L \$20\.50, loss-limit headroom \$80\.00/);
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
  assert.match(body, /<b>#25<\/b> Ops page <b class="p p-building">building<\/b> tests, 5m/);
  assert.match(body, /not ok 2 - uses \[secret\]/);
  assert.match(body, /p-shipped">shipped/);
  assert.match(body, /href="https:\/\/mormo\.example\/changes\/24\?k=x"/);
  assert.match(body, /href="https:\/\/mormo\.example\/changes\?k=y">All self-edits/, "links the full list");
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
  assert.match(body, /p-timedout">timed out/);
  assert.doesNotMatch(body, /class="p p-building"/);
});

test("ops page: the brief design, and dense on a phone: inline mono labels, not one line per column", async () => {
  const { get, signed } = setup();
  const css = (await get(`/ops${signed()}`)).body.match(/<style>(.*?)<\/style>/s)?.[1] ?? "";
  assert.match(css, /--paper:#f7f3ec/, "warm paper");
  assert.match(css, /prefers-color-scheme:dark\)\{:root\{--paper:#1b1916/, "dark when the device is");
  assert.match(css, /body\{[^}]*sans-serif/);
  assert.match(css, /h2\{font:[^}]*ui-monospace[^}]*text-transform:uppercase/, "section heads are small mono labels");
  const phone = css.match(/@media\(max-width:700px\)\{(.*?)\}\}/s)?.[1] ?? "";
  assert.match(phone, /tr\{display:flex;flex-wrap:wrap/, "a row's cells flow on one line and wrap");
  assert.match(phone, /td\{display:inline;padding:0/);
  assert.doesNotMatch(phone, /padding:[^;]*6\.5rem|position:absolute/, "no fixed label column stacking every value");
  assert.match(phone, /td::before\{content:attr\(data-label\);[^}]*font:500 \.62rem ui-monospace/, "labels are small and mono");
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
  assert.match(body, /<h2>Torrents<\/h2><p>VPN <b class="p p-down">down<\/b> VPN down/);
  assert.match(body, /wg0 isn&#39;t up/);
  assert.match(body, /Disk 5\.0 GB of 100\.0 GB/);
  assert.match(body, /abcde12345[\s\S]*42%/);
  // Same labelled cells as every other table, so on a phone a job is one or two dense lines.
  assert.match(body, /<td data-label="job"><code>abcde12345<\/code><\/td><td data-label="state">/);
  const none = setup();
  assert.doesNotMatch((await none.get(`/ops${none.signed()}`)).body, /Torrents/);
});
