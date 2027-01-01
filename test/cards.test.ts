import { test } from "node:test";
import assert from "node:assert/strict";
import { cardBody, cardText, esc, firstSentences, isHash, readCard, shortHash } from "../src/cards.js";
import { buildCard, shipCard } from "../src/changes.js";
import { Alerts, formatAlert } from "../src/alerts/alerts.js";
import { approvalMessage } from "../src/agent/agent.js";
import { Scheduler, taskCard } from "../src/proactive/scheduler.js";
import { saveTaskResult } from "../src/proactive/tasks.js";
import { ChatLog, recordTo } from "../src/app-chat.js";
import { CliServer } from "../src/cli.js";
import { approvalPage, detailsRoute } from "../src/details.js";
import { openDb } from "../src/db.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forPlainChannel, parse, PART } from "../src/markdown.js";
import { noteFor } from "../src/push.js";
import type { BuildResult } from "../src/selfedit.js";

// Snapshots of each system message as the app gets it (the card head and the parsed tree under
// it) and as Signal gets it (flattened plain text). If one changes, check it on a phone first.

const BASE = "https://mormo.pasiphae.io";
const TZ = "America/New_York";
const AT = Date.UTC(2026, 11, 30, 2, 15);
const COMMIT = "de8ab1158728f206e2dad2a6efcaef8786b3585a";
const DIFF = "9f2c4e1a7b3d5f60812a4c6e8b0d2f4a6c8e0b2d4f6a8c0e2b4d6f8a0c2e4b6d";
const link = (p: string) => `${BASE}${p}?k=sig`;
const r: BuildResult = { id: "182", status: "ready", commit: COMMIT, diff_hash: DIFF, typecheck: "pass", tests: "pass", tests_passed: "940", evals: "pass", finished_at: AT / 1000, files: ["src/markdown.ts"], summary: "Long builder notes…" };

/** What the app shows for a message: its head, and the tree under it. */
const app = (text: string) => {
  const first = text.split(PART)[0]!;
  return { card: readCard(first), doc: parse(cardBody(first), BASE) };
};

test("cards: build ready, as the app and Signal get it", () => {
  const text = cardText(buildCard(r, "PWA chat formatting", link("/changes/182"), 0), TZ);
  assert.deepEqual(app(text), {
    card: { title: "Self-edit #182 ready: PWA chat formatting", kind: "Self-edit #182", status: "ready" },
    doc: [
      {
        t: "p",
        c: [
          { t: "text", v: "Typecheck and tests passed; behaviour suite passed." },
          { t: "br" },
          { t: "text", v: "2026-12-30 02:15 UTC (21:15[-1] New York, local)" },
          { t: "br" },
          { t: "text", v: "Commit " },
          { t: "hash", v: COMMIT, short: "de8ab11…" },
          { t: "br" },
          { t: "text", v: "diff_hash " },
          { t: "hash", v: DIFF, short: "9f2c4e1…" },
        ],
      },
      { t: "card", href: link("/changes/182"), title: "Full review", line: "Self-edit #182 · summary, checks, every file and the diff" },
    ],
  });
  assert.equal(
    forPlainChannel(text),
    [
      "Self-edit #182 ready: PWA chat formatting",
      "Self-edit #182 · ready",
      "Typecheck and tests passed; behaviour suite passed.",
      "2026-12-30 02:15 UTC (21:15[-1] New York, local)",
      `Commit ${COMMIT}`,
      `diff_hash ${DIFF}`,
      "Full review",
      link("/changes/182"),
    ].join("\n"),
  );
  // Off chat: the builder's notes, the file list and the test counts are on the review page.
  assert.doesNotMatch(text, /Long builder notes|src\/markdown|940/);
  assert.deepEqual([noteFor(text, "task").title, noteFor(text, "task").body], ["Self-edit #182 ready: PWA chat formatting", "Self-edit #182 · ready"]);
});

test("cards: build ready with its ship approval, which stays whole and goes out as written", () => {
  const ask = `🔐 Needs your OK (code K7FA)\nApproval batch 12 · waiting on you\nShip self-edit #182: deploy to Mormo and push to GitHub.\nDiff: ${link("/changes/182")}\ndiff_hash ${DIFF}\n\nReply "yes K7FA" to ship it or "no K7FA" to drop it.`;
  const c = buildCard(r, "PWA chat formatting", link("/changes/182"), 0);
  c.status = "waiting on you";
  const text = cardText(c, TZ) + PART + ask;
  assert.equal(app(text).card?.status, "waiting on you");
  const signal = forPlainChannel(text);
  assert.ok(signal.endsWith(PART + ask), "the approval reaches Signal exactly as written");
  assert.match(signal, /^Self-edit #182 ready: PWA chat formatting\nSelf-edit #182 · waiting on you\n/);
});

test("cards: ship outcomes, as the app and Signal get them", () => {
  const shipped = cardText(shipCard({ id: "182", status: "shipped", detail: "deployed", at: AT / 1000 }, "PWA chat formatting", link("/changes/182"), r), TZ);
  assert.deepEqual(app(shipped).card, { title: "Self-edit #182 shipped: PWA chat formatting", kind: "Self-edit #182", status: "shipped" });
  assert.equal(
    forPlainChannel(shipped),
    [
      "Self-edit #182 shipped: PWA chat formatting",
      "Self-edit #182 · shipped",
      "Deployed; Mormo is running it.",
      "2026-12-30 02:15 UTC (21:15[-1] New York, local)",
      `Commit ${COMMIT}`,
      `diff_hash ${DIFF}`,
      "Full review",
      link("/changes/182"),
    ].join("\n"),
  );
  const failed = cardText(shipCard({ id: "182", status: "failed", detail: "npm ci failed\n…200 lines of log…", at: AT / 1000 }, "PWA chat formatting", link("/changes/182")), TZ);
  assert.deepEqual(app(failed).card?.status, "ship failed");
  assert.match(forPlainChannel(failed), /\nnpm ci failed\n/);
  assert.doesNotMatch(failed, /200 lines/, "the shipper's log stays on the page");
});

test("cards: an approval request keeps the exact action, as Signal and the app get it", () => {
  const summary = "Send 0.5 ETH to 0x52908400098527886E0F7030069857D2E4169EE7 (vitalik.eth) from the hot wallet.\nAction 3c116f91859b";
  const text = approvalMessage("K7FA", [{ summary, note: "⚖️ Legal check: fine." }], "2026-12-30 02:45 UTC (21:45[-1] New York, local)", { batch: 12, link: link("/approvals/12") });
  assert.equal(
    text,
    [
      "🔐 Needs your OK (code K7FA)",
      "Approval batch 12 · waiting on you",
      "Send 0.5 ETH to 0x52908400098527886E0F7030069857D2E4169EE7 (vitalik.eth) from the hot wallet.",
      "Action 3c116f91859b",
      "",
      "⚖️ Legal check: fine.",
      "",
      'Reply "yes K7FA" to go ahead or "no K7FA" to cancel. Expires in 30 minutes, at 2026-12-30 02:45 UTC (21:45[-1] New York, local).',
      link("/approvals/12"),
    ].join("\n"),
  );
  // Signal: exactly as written, recipient, amount and address in full, never behind the link.
  assert.equal(forPlainChannel(text), text);
  // The push names the batch only: the action is never on the lock screen.
  const n = noteFor(text, undefined, () => 12);
  assert.deepEqual([n.title, n.body], ["Approval waiting", "Batch 12: open the app to review it."]);
  // The batch's details page has the whole action too, and never the code.
  const page = approvalPage(
    { batch: 12, code: "K7FA", state: "pending", expires_at: AT + 30 * 60_000, items: [{ id: "x", code: "K7FA", batch: 12, item: 1, tool: "send_eth", input: {}, summary, created_at: AT, expires_at: AT + 30 * 60_000, status: "pending" }] },
    TZ,
  );
  assert.match(page, /0x52908400098527886E0F7030069857D2E4169EE7/);
  assert.match(page, /0\.5 ETH/);
  assert.doesNotMatch(page, /K7FA/);
});

test("cards: an approval's page has all of what runs, whatever its text left out, with nothing hidden or live in it", () => {
  const item = (tool: string, input: unknown, summary: string) =>
    approvalPage({ batch: 3, code: "K7FA", state: "pending", expires_at: AT, items: [{ id: "x", code: "K7FA", batch: 3, item: 1, tool, input, summary, created_at: AT, expires_at: AT, status: "pending" }] }, TZ, {}, ["https://preview.example"]);
  const long = `echo ${"x".repeat(1500)} '<b>end</b>' \u202e K7FA`;
  const input = { source: { kind: "npm", name: "left-pad", version: "1.3.0" }, network: "fetch", limits: { time_s: 600 }, commands: ["npm test", long], steps: ["Run its tests", "Print <i>something</i>"] };
  const page = item("research_trial", input, "Run a research trial of npm:left-pad@1.3.0. Commands:\n1. npm test\n[… 900 more characters. Full text: https://mormo.example/p/abc]\nAction 3c116f91859b");
  assert.ok(page.includes(`echo ${"x".repeat(1500)} &#39;&#60;b&#62;end&#60;/b&#62;&#39; &#60;U+202E&#62; `), "the whole command, escaped, its invisible character shown");
  assert.match(page, /Command 2 of 2<\/h3><p class="said">Mormo says: Print &#60;i&#62;something/);
  assert.doesNotMatch(page, /K7FA|more characters/);
  // A list of steps that doesn't match the commands would explain the wrong ones.
  assert.doesNotMatch(item("research_trial", { ...input, steps: ["Run its tests"] }, "Try it."), /Run its tests/);

  // Any other tool: the fields its text cut or never mentioned. Only Mormo's own addresses can be tapped.
  const mail = item("mail_send", { to: ["ann@example.com"], body: `Hi. ${"word ".repeat(200)}The end.`, __pinned: "internal" }, "Send email\nTo: ann@example.com\n\nHi. ... (900 more chars)\nSee https://preview.example/toy/. Not https://preview.example.evil.example/ or https://evil.example");
  assert.match(mail, /The end\.<\/pre>/);
  assert.doesNotMatch(mail, /internal/);
  assert.deepEqual([...mail.matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]), ["https://preview.example/toy/"]);
});

test("cards: alerts, as the app and Signal get them", () => {
  const text = formatAlert(
    { id: 7, severity: "urgent", title: "Wallet drained: 3 ETH left hot_wallet", detail: "Tx 0xab12000000000000000000000000000000000000000000000000000000002060 moved 3 ETH. Not a known address. Check the explorer.", link: "https://etherscan.io/tx/0x5c5" },
    0,
    { tz: TZ, at: AT, details: link("/alerts/7") },
  );
  assert.deepEqual(app(text), {
    card: { title: "Wallet drained: 3 ETH left hot_wallet", kind: "Alert #7", status: "urgent" },
    doc: [
      {
        t: "p",
        c: [
          { t: "text", v: "Tx 0xab12000000000000000000000000000000000000000000000000000000002060 moved 3 ETH. Not a known address. Check the explorer." },
          { t: "br" },
          { t: "text", v: "2026-12-30 02:15 UTC (21:15[-1] New York, local)" },
          { t: "br" },
          { t: "text", v: 'Reply "ack" to silence it.' },
        ],
      },
      { t: "card", href: link("/alerts/7"), title: "Alert #7 details", line: "Alert · Alert #7" },
    ],
  });
  assert.equal(
    forPlainChannel(text),
    [
      "Wallet drained: 3 ETH left hot_wallet",
      "Alert #7 · urgent",
      "Tx 0xab12000000000000000000000000000000000000000000000000000000002060 moved 3 ETH. Not a known address. Check the explorer.",
      "2026-12-30 02:15 UTC (21:15[-1] New York, local)",
      'Reply "ack" to silence it.',
      "Alert #7 details",
      link("/alerts/7"),
    ].join("\n"),
    "an underscore in a title stays as written",
  );
  const n = noteFor(text, "alert");
  assert.deepEqual([n.kind, n.severity, n.title, n.body, n.tag], ["alert", "urgent", "Wallet drained: 3 ETH left hot_wallet", "Alert #7 · urgent", "alert-7"]);
});

test("cards: task results, as the app and Signal get them", () => {
  const short = taskCard({ id: 3, title: "ETH price watch" }, "ETH is at $3,120, up 2% today.", AT, TZ, { href: link("/tasks/3"), label: "Task #3" });
  assert.deepEqual(app(short), {
    card: { title: "🔁 ETH price watch", kind: "Task #3", status: "done" },
    doc: [
      { t: "p", c: [{ t: "text", v: "ETH is at $3,120, up 2% today." }, { t: "br" }, { t: "text", v: "2026-12-30 02:15 UTC (21:15[-1] New York, local)" }] },
      { t: "card", href: link("/tasks/3"), title: "Task #3", line: "Task · " + "mormo.pasiphae.io" },
    ],
  });
  assert.equal(forPlainChannel(short), ["🔁 ETH price watch", "Task #3 · done", "ETH is at $3,120, up 2% today.", "2026-12-30 02:15 UTC (21:15[-1] New York, local)", "Task #3", link("/tasks/3")].join("\n"));
  // A long result gives its first sentences; the whole of it is on the task's page.
  const long = taskCard({ id: 3, title: "News digest" }, `Three stories today. The first is long.\n- ${"detail ".repeat(60)}\n- more`, AT, TZ);
  assert.match(long, /^\*\*🔁 News digest\*\*\nTask #3 · done\nThree stories today\. The first is long\. …\n/);
  assert.doesNotMatch(long, /detail detail/);
});

test("cards: a hash shows short in the app and whole in Signal", () => {
  assert.equal(shortHash(COMMIT), "de8ab11…");
  assert.equal(shortHash("0x52908400098527886E0F7030069857D2E4169EE7"), "0x5290…9EE7");
  assert.deepEqual(parse("Tx `0xab12000000000000000000000000000000000000000000000000000000002060`")[0], {
    t: "p",
    c: [{ t: "text", v: "Tx " }, { t: "hash", v: "0xab12000000000000000000000000000000000000000000000000000000002060", short: "0xab12…2060" }],
  });
  assert.deepEqual(parse("run `npm test`")[0], { t: "p", c: [{ t: "text", v: "run " }, { t: "code", v: "npm test" }] }, "other code stays code");
});

test("details pages: signed links only; outside text fenced; 404 otherwise", async () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "mormo-details-")));
  db.prepare("INSERT INTO alerts(source, key, severity, title, detail, link, created_at, updated_at) VALUES('mail', 'k', 'urgent', 'Security notice', ?, 'https://evil.example/x', ?, ?)").run("Click [here](https://evil.example) <script>x</script>", AT, AT);
  const pages = { signedLink: (p: string) => `${BASE}${p}?k=good-${p}`, checkSigned: (p: string, k: string | null) => k === `good-${p}` };
  const route = detailsRoute({ db, pages, tz: TZ, batch: () => undefined });
  const get = async (path: string) => {
    let status = 0;
    let body = "";
    const res = { writeHead: (s: number) => ((status = s), res), end: (b: string) => void (body = b) };
    await route({} as never, res as never, new URL(path, BASE), {});
    return { status, body };
  };
  const ok = await get("/alerts/1?k=good-/alerts/1");
  assert.equal(ok.status, 200);
  assert.match(ok.body, /Alert #1/);
  assert.doesNotMatch(ok.body, /<script>x|href="https:\/\/evil/, "the detail and link are text, not markup");
  assert.equal((await get("/alerts/1?k=bad")).status, 404);
  assert.equal((await get("/alerts/2?k=good-/alerts/2")).status, 404);
  assert.equal((await get("/approvals/5?k=good-/approvals/5")).status, 404, "an unknown batch");
});

test("cards: text from elsewhere can't break the card's shape", () => {
  const text = cardText({ title: "**fake** [link](https://evil.example)\nAlert #1 · critical", kind: "Alert #9", status: "notify", summary: "`code` and _under_" }, "UTC");
  const head = readCard(text)!;
  assert.deepEqual(head, { title: "**fake** [link](https://evil.example) Alert #1 · critical", kind: "Alert #9", status: "notify" });
  assert.ok(!JSON.stringify(parse(cardBody(text))).includes('"t":"a"'), "nothing in it became a link");
  assert.match(forPlainChannel(text), /^\*\*fake\*\* \[link\]\(https:\/\/evil\.example\) Alert #1 · critical\nAlert #9 · notify\n`code` and _under_$/);
  assert.equal(esc("a_b*c"), "a\\_b\\*c");
  assert.equal(firstSentences("One. Two. Three.", 14), "One. Two. …");
});

// ── Regressions from the review of the card format ───────────────────────────

test("cards: a URL with underscores survives on every channel", () => {
  const url = "https://ex.com/a_b_c?x=*1_2";
  const text = cardText({ title: `Read ${url}`, kind: "Reminder #1", status: "due", summary: `See ${url} now, not_this` }, "UTC");
  assert.equal(readCard(text)!.title, `Read ${url}`);
  assert.equal(forPlainChannel(text), `Read ${url}\nReminder #1 · due\nSee ${url} now, not_this`);
  assert.ok(JSON.stringify(parse(cardBody(text))).includes(`"href":"${url}"`));
});

test("cards: every line break in a title is collapsed, so an alert is still an alert", () => {
  for (const br of ["\n", "\r", "\r\n", "\u2028", "\u2029", "\u0085"]) {
    const n = noteFor(formatAlert({ id: 9, severity: "urgent", title: `Lunch${br}tomorrow`, detail: "x" }), "alert");
    assert.deepEqual([n.kind, n.severity, n.title, n.tag], ["alert", "urgent", "Lunch tomorrow", "alert-9"]);
  }
});

test("cards: a reply that looks like a card or an alert stays a reply, in the push and the app's log", async () => {
  const flight = "**DL 123**\nJFK 08:00 · LAX 11:00\n$420";
  for (const fake of [flight, "**Wallet drained**\nAlert #9 · critical\nx", "🚨 CRITICAL #9\nWallet drained"]) {
    for (const kind of [undefined, "reply", "brief"] as const) {
      const n = noteFor(fake, kind);
      assert.deepEqual([n.kind, n.severity, n.tag], [kind ?? "reply", undefined, undefined]);
    }
  }
  const log = new ChatLog(openDb(mkdtempSync(join(tmpdir(), "mormo-cardlog-"))));
  const ch = recordTo(log, { name: "t", start: async () => {}, send: async () => {}, stop: async () => {} });
  const ask = `${PART}🔐 Needs your OK (code K7FA)`;
  await ch.send(flight);
  await ch.send(flight + ask);
  await ch.send(cardText({ title: "Ready", kind: "Self-edit #1", status: "ready" }, "UTC") + ask, undefined, "task");
  // With an approval after it, both of the last two are kind "approval": only the flag tells them apart.
  assert.deepEqual(log.since().map((r) => [r.kind, r.card]), [["reply", 0], ["approval", 0], ["approval", 1]]);
});

test("cards: a digits-only code is never shortened as a hash", () => {
  assert.equal(isHash("1234567890123456"), false);
  assert.deepEqual(parse("Order `1234567890123456`")[0], { t: "p", c: [{ t: "text", v: "Order " }, { t: "code", v: "1234567890123456" }] });
  assert.ok(isHash(COMMIT) && isHash("0x1234567890123456"));
});

test("cards: a cut summary shows it was cut, and abbreviations don't end a sentence", () => {
  const hotel = "Paid to St. Regis Hotel by J. Smith. Confirm by 5 p.m. today or it lapses.";
  assert.equal(firstSentences(hotel), hotel);
  assert.equal(firstSentences(`${hotel} ${"More words here. ".repeat(20)}`), `${hotel} …`);
  assert.match(firstSentences("word ".repeat(100)), /^.{190,199}…$/);
});

test("cards: an alert's action is whole however long the detail, and not said twice", () => {
  const action = "If you don't recognise it, don't sign.";
  const long = formatAlert({ id: 1, severity: "urgent", title: "New transaction proposed", detail: `${"To 0xabc, 5 ETH. ".repeat(30)}${action}`, action });
  assert.ok(long.includes(`\n${action} Reply "ack" to silence it.`));
  const short = formatAlert({ id: 1, severity: "notify", title: "Invite", detail: `From Al. ${action}`, action });
  assert.equal(short.split(action).length, 2);
  assert.match(short, /\nFrom Al\.\n/);
});

test("alerts: a held or repeated alert's card keeps the time it happened, and its action", async () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "mormo-alert-at-")));
  const sent: string[] = [];
  let quiet = true;
  const a = new Alerts({ db, send: async (t) => void sent.push(t), record: async () => {}, quiet: () => quiet });
  const id = await a.raise({ source: "wallets", key: "k", severity: "notify", title: "Sent", detail: "3 ETH left. Check it.", action: "Check it." });
  const then = Date.now() - 5 * 3600_000;
  db.prepare("UPDATE alerts SET created_at = ? WHERE id = ?").run(then, id);
  quiet = false;
  await a.tick();
  const at = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.includes(at(then)), sent[0]);
  assert.match(sent[0]!, /\n3 ETH left\.\n[^]*\nCheck it\./);
  // Going up in severity is a new event; its repeats keep that time.
  await a.raise({ source: "wallets", key: "k", severity: "urgent", title: "Sent", detail: "All of it." });
  const up = Date.now() - 3600_000;
  db.prepare("UPDATE alerts SET escalated_at = ?, last_sent_at = ? WHERE id = ?").run(up, up, id);
  await a.tick();
  assert.equal(sent.length, 3);
  assert.ok(sent[2]!.includes(at(up)) && sent[2]!.includes("reminder 1"), sent[2]);
});

test("cards: a short task result keeps its markdown and lines", () => {
  const text = taskCard({ id: 3, title: "Prices" }, "- **AAPL** 200\n- [MSFT](https://x.com/m) 400", AT, "UTC");
  assert.equal(forPlainChannel(text), "🔁 Prices\nTask #3 · done\n- AAPL 200\n- MSFT\nhttps://x.com/m\n400\n2026-12-30 02:15 UTC");
  assert.equal(app(text).doc[0]!.t, "ul");
  // A long one is flattened before it is cut, so no markup shows in the summary.
  assert.match(taskCard({ id: 3, title: "P" }, `**ETH** is up. ${"x ".repeat(200)}`, AT, "UTC"), /\nETH is up\. …\n/);
});

test("tasks: each run's full result stays on its own page; quiet runs don't replace it", async () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "mormo-runs-")));
  const now = Date.now();
  db.prepare("INSERT INTO tasks(id, kind, title, spec, schedule, next_run, created_at) VALUES(3, 'agent', 'Digest', '{\"prompt\":\"x\"}', 'every:60', ?, ?)").run(now, now);
  const digest = `First story. ${"long ".repeat(700)}THE END`;
  const replies = [digest, "NOTHING"];
  const sent: string[] = [];
  const s = new Scheduler({
    cfg: { timezone: "UTC" }, db, mail: [], send: async (t: string) => void sent.push(t), serial: (f: () => Promise<unknown>) => f(), onError: (_w: string, e: unknown) => { throw e; },
    agent: { isolatedTurn: async () => ({ reply: replies.shift()!, notices: [] }), recordEvent: async () => {} },
    taskLink: (id: number, run?: number) => `${BASE}/tasks/${id}${run ? `/runs/${run}` : ""}`,
  } as never);
  await s.runTasks(() => now);
  db.prepare("UPDATE tasks SET next_run = ? WHERE id = 3").run(now);
  await s.runTasks(() => now + 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /\/tasks\/3\/runs\/1\)$/);
  const pages = { signedLink: (p: string) => p, checkSigned: (p: string, k: string | null) => k === `good-${p}` };
  const route = detailsRoute({ db, pages, tz: "UTC", batch: () => undefined });
  const get = async (path: string, key = path) => {
    let body = "";
    let status = 0;
    const res = { writeHead: (c: number) => ((status = c), res), end: (b: string) => void (body = b) };
    await route({} as never, res as never, new URL(`${path}?k=good-${key}`, BASE), {});
    return { status, body };
  };
  for (const p of ["/tasks/3", "/tasks/3/runs/1"]) assert.match((await get(p)).body, /THE END/);
  assert.equal((await get("/tasks/3/runs/2")).status, 404);
  assert.equal((await get("/alerts/3/runs/1")).status, 404);
  assert.equal((await get("/tasks/3/runs/1", "/tasks/3")).status, 404, "a link opens only what it was signed for");
  assert.ok(saveTaskResult(db, 3, now, "x") > 1);
});

test("reminders: a list keeps its lines, and the push carries the words that matter", async () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "mormo-rem-")));
  const ins = db.prepare("INSERT INTO reminders(text, due_at, status, created_at) VALUES(?, ?, 'pending', ?)");
  const now = Date.now();
  ins.run("Pack:\n- passport\n- meds_kit", now - 2, now);
  ins.run("Call the bank about the wire transfer and ask them to raise the limit before 5pm", now - 1, now);
  const sent: string[] = [];
  const s = new Scheduler({ cfg: { timezone: "UTC" }, db, mail: [], send: async (t: string) => void sent.push(t), serial: (f: () => Promise<unknown>) => f(), agent: { recordEvent: async () => {} } } as never);
  await (s as unknown as { reminders(): Promise<void> }).reminders();
  assert.match(forPlainChannel(sent[0]!), /^⏰ Pack:\nReminder #1 · due\n- passport\n- meds_kit\n/);
  assert.equal(noteFor(sent[0]!, "reminder").body, "- passport - meds_kit");
  const n = noteFor(sent[1]!, "reminder");
  assert.equal(`${n.title}${n.body}`.replace("……", " "), "⏰ Call the bank about the wire transfer and ask them to raise the limit before 5pm");
  const t = noteFor(taskCard({ id: 3, title: "ETH" }, "ETH is at $3,120.", AT, "UTC"), "task");
  assert.deepEqual([t.title, t.body], ["🔁 ETH", "ETH is at $3,120."]);
});

test("details: a link Mormo's code built can be tapped; one from mail can't", async () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "mormo-link-")));
  const ins = db.prepare("INSERT INTO alerts(source, key, severity, title, detail, link, created_at, updated_at) VALUES(?, ?, 'urgent', 't', 'd', ?, 1, 1)");
  const safe = "https://app.safe.global/transactions/tx?safe=eth:0x1&id=multisig_0x1_0x2";
  ins.run("wallets", "a", safe);
  ins.run("mail", "b", "https://evil.example/x");
  ins.run("wallets", "c", "javascript:alert(1)");
  const { alertPage } = await import("../src/details.js");
  assert.ok(alertPage(db, 1, "UTC")!.includes(`href="${safe.replace("&", "&amp;")}"`));
  assert.doesNotMatch(alertPage(db, 2, "UTC")!, /href="https:\/\/evil/);
  assert.doesNotMatch(alertPage(db, 3, "UTC")!, /href="javascript/);
});

test("cli: an attached chat gets a card as plain text", () => {
  const cli = new CliServer({ pending: () => [] } as never);
  const out: string[] = [];
  (cli as unknown as { clients: Set<unknown> }).clients.add({ chat: true, busy: false, sock: { destroyed: false, write: (s: string) => out.push(s) } });
  cli.deliver(cardText({ title: "⏰ check foo_bar", kind: "Reminder #1", status: "due", link: { href: link("/tasks/3"), label: "Task #3" } }, "UTC"));
  assert.equal(JSON.parse(out[0]!).text, `⏰ check foo_bar\nReminder #1 · due\nTask #3\n${link("/tasks/3")}`);
});
