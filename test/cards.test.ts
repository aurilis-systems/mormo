import { test } from "node:test";
import assert from "node:assert/strict";
import { cardBody, cardText, esc, firstSentences, readCard, shortHash } from "../src/cards.js";
import { buildCard, shipCard } from "../src/changes.js";
import { formatAlert } from "../src/alerts/alerts.js";
import { approvalMessage } from "../src/agent/agent.js";
import { taskCard } from "../src/proactive/scheduler.js";
import { approvalPage, detailsRoute } from "../src/details.js";
import { openDb } from "../src/db.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forPlainChannel, parse, PART, RENDER_SCRIPT } from "../src/markdown.js";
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
          { t: "text", v: "2026-12-30 02:15 UTC (2026-12-29 21:15 New York, local)" },
          { t: "br" },
          { t: "text", v: "Commit " },
          { t: "hash", v: COMMIT, short: "de8ab11" },
          { t: "br" },
          { t: "text", v: "diff_hash " },
          { t: "hash", v: DIFF, short: "9f2c4e1" },
        ],
      },
      { t: "card", href: link("/changes/182"), title: "Review #182", line: "Code change · Change 182" },
    ],
  });
  assert.equal(
    forPlainChannel(text),
    [
      "Self-edit #182 ready: PWA chat formatting",
      "Self-edit #182 · ready",
      "Typecheck and tests passed; behaviour suite passed.",
      "2026-12-30 02:15 UTC (2026-12-29 21:15 New York, local)",
      `Commit ${COMMIT}`,
      `diff_hash ${DIFF}`,
      "Review #182",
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
      "2026-12-30 02:15 UTC (2026-12-29 21:15 New York, local)",
      `Commit ${COMMIT}`,
      `diff_hash ${DIFF}`,
      "Review #182",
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
  const text = approvalMessage("K7FA", [{ summary, note: "⚖️ Legal check: fine." }], "2026-12-30 02:45 UTC (2026-12-29 21:45 New York, local)", { batch: 12, link: link("/approvals/12") });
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
      'Reply "yes K7FA" to go ahead or "no K7FA" to cancel. Expires in 30 minutes, at 2026-12-30 02:45 UTC (2026-12-29 21:45 New York, local).',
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

test("cards: alerts, as the app and Signal get them", () => {
  const text = formatAlert(
    { id: 7, severity: "urgent", title: "Wallet drained: 3 ETH left hot_wallet", detail: "Tx 0xab12000000000000000000000000000000000000000000000000000000002060 moved 3 ETH. Not a known address. Check the explorer.", link: "https://etherscan.io/tx/0x5c5" },
    0,
    { tz: TZ, at: AT, details: link("/alerts/7") },
  );
  assert.deepEqual(app(text), {
    card: { title: "⚠️ Wallet drained: 3 ETH left hot_wallet", kind: "Alert #7", status: "urgent" },
    doc: [
      {
        t: "p",
        c: [
          { t: "text", v: "Tx 0xab12000000000000000000000000000000000000000000000000000000002060 moved 3 ETH. Not a known address." },
          { t: "br" },
          { t: "text", v: "2026-12-30 02:15 UTC (2026-12-29 21:15 New York, local)" },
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
      "⚠️ Wallet drained: 3 ETH left hot_wallet",
      "Alert #7 · urgent",
      "Tx 0xab12000000000000000000000000000000000000000000000000000000002060 moved 3 ETH. Not a known address.",
      "2026-12-30 02:15 UTC (2026-12-29 21:15 New York, local)",
      'Reply "ack" to silence it.',
      "Alert #7 details",
      link("/alerts/7"),
    ].join("\n"),
    "an underscore in a title stays as written",
  );
  const n = noteFor(text);
  assert.deepEqual([n.kind, n.severity, n.title, n.body, n.tag], ["alert", "urgent", "⚠️ Wallet drained: 3 ETH left hot_wallet", "Alert #7 · urgent", "alert-7"]);
});

test("cards: task results, as the app and Signal get them", () => {
  const short = taskCard({ id: 3, title: "ETH price watch" }, "ETH is at $3,120, up 2% today.", AT, TZ, { href: link("/tasks/3"), label: "Task #3" });
  assert.deepEqual(app(short), {
    card: { title: "🔁 ETH price watch", kind: "Task #3", status: "done" },
    doc: [
      { t: "p", c: [{ t: "text", v: "ETH is at $3,120, up 2% today." }, { t: "br" }, { t: "text", v: "2026-12-30 02:15 UTC (2026-12-29 21:15 New York, local)" }] },
      { t: "card", href: link("/tasks/3"), title: "Task #3", line: "Task · " + "mormo.pasiphae.io" },
    ],
  });
  assert.equal(forPlainChannel(short), ["🔁 ETH price watch", "Task #3 · done", "ETH is at $3,120, up 2% today.", "2026-12-30 02:15 UTC (2026-12-29 21:15 New York, local)", "Task #3", link("/tasks/3")].join("\n"));
  // A long result gives its first sentences; the whole of it is on the task's page.
  const long = taskCard({ id: 3, title: "News digest" }, `Three stories today. The first is long.\n- ${"detail ".repeat(60)}\n- more`, AT, TZ);
  assert.match(long, /^\*\*🔁 News digest\*\*\nTask #3 · done\nThree stories today\. The first is long\.\n/);
  assert.doesNotMatch(long, /detail detail/);
});

test("cards: a hash shows short in the app and whole in Signal; a tap copies it", () => {
  assert.equal(shortHash(COMMIT), "de8ab11");
  assert.equal(shortHash("0x52908400098527886E0F7030069857D2E4169EE7"), "0x5290…9EE7");
  assert.deepEqual(parse("Tx `0xab12000000000000000000000000000000000000000000000000000000002060`")[0], {
    t: "p",
    c: [{ t: "text", v: "Tx " }, { t: "hash", v: "0xab12000000000000000000000000000000000000000000000000000000002060", short: "0xab12…2060" }],
  });
  assert.deepEqual(parse("run `npm test`")[0], { t: "p", c: [{ t: "text", v: "run " }, { t: "code", v: "npm test" }] }, "other code stays code");
  assert.match(RENDER_SCRIPT, /n\.t==='hash'/);
  assert.match(RENDER_SCRIPT, /navigator\.clipboard\.writeText\(v\)/);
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
  assert.equal(firstSentences("One. Two. Three."), "One. Two.");
});
