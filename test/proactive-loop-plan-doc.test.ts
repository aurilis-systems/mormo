import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// docs/proactive-loop-plan.md scopes the agenda loop: a store of Mormo's open commitments and a
// periodic tick that asks the owner when they're actionable. These checks keep the parts the
// owner asked for (inventory, where state is lost, store, tick, asks, safety, cost and kill
// switch, a build plan with tests), keep its code references real, and keep secrets out of it:
// it's pushed to GitHub.

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (f: string) => readFileSync(join(root, f), "utf8");
const DOC = "docs/proactive-loop-plan.md";
const doc = read(DOC);

/** The text of a numbered "## N." section, up to the next "## ". */
function section(n: number): string {
  const start = doc.indexOf(`\n## ${n}.`);
  assert.ok(start !== -1, `${DOC} has no section ${n}`);
  const end = doc.indexOf("\n## ", start + 1);
  return doc.slice(start, end === -1 ? undefined : end);
}

const TITLES = [
  "Goals and non-goals",
  "What exists today",
  "Where state gets lost",
  "The agenda store",
  "The tick",
  "Asks: batching, quiet hours, rate limits, no repeats",
  "How it fits with what exists",
  "Safety",
  "Cost and the kill switch",
  "Build plan",
  "Open questions for the owner",
];

test("the plan exists and has every section, in order, ending with open questions", () => {
  assert.ok(existsSync(join(root, DOC)));
  assert.match(doc, /^# Proactive loop: /);
  assert.match(doc, /A plan only; no code changes yet\./);
  TITLES.forEach((t, i) => assert.ok(section(i + 1).startsWith(`\n## ${i + 1}. ${t}`), `section ${i + 1} should be "${t}"`));
  assert.equal(doc.indexOf(`\n## ${TITLES.length + 1}.`), -1, "nothing after the open questions");
  const questions = section(TITLES.length).split("\n").filter((l) => /^\d+\. /.test(l));
  assert.ok(questions.length >= 4, `${questions.length} open questions`);
});

test("the inventory covers every mechanism the owner named", () => {
  const inv = section(2);
  for (const p of [/Events/, /Reminders/, /Standing tasks/, /watchdog/i, /Followups/, /Pending notes/, /Approvals/, /Self-edit pipeline/, /Briefs/, /30 minutes/]) {
    assert.match(inv, p);
  }
});

test("it says where state gets lost, with the owner's examples", () => {
  const lost = section(3);
  for (const p of [/\*\*Expired approvals\.\*\*/, /Expired ship offers fall off the queue/, /one owner code per step/, /Note-based pending work/, /Flights found, never followed up/, /Owed replies pile up/]) {
    assert.match(lost, p);
  }
});

test("the store has dependencies, a due time and a status, and only owner-side turns write it", () => {
  const store = section(4);
  assert.match(store, /CREATE TABLE IF NOT EXISTS agenda \(/);
  for (const col of ["waits_on", "due_at", "status"]) assert.match(store, new RegExp(`\\b${col}\\b`));
  assert.match(store, /refused in event, triage, mail-woken and standing-task turns/);
});

test("the tick is code first and calls the model only when something is actionable", () => {
  const tick = section(5);
  assert.match(tick, /Deterministic checks, in code, no model/);
  assert.match(tick, /no\s+network, no model/);
  assert.match(tick, /Model only when something needs a proposal/);
  const asks = section(6);
  for (const p of [/Quiet hours/, /Rate limits/, /No repeats/, /One message per tick/]) assert.match(asks, p);
});

test("safety: propose only, existing approvals and legal check, no self-approval, no instructions from mail", () => {
  const s = section(8);
  assert.match(s, /The loop can only propose/);
  assert.match(s, /No self-approval/);
  assert.match(s, /legal check still runs/i);
  assert.match(s, /Never acts on instructions from email or web content/);
  assert.match(s, /wrapUntrusted/);
  assert.match(s, /Nothing private leaves the server/);
});

test("it estimates cost per day and has a kill switch", () => {
  const c = section(9);
  assert.match(c, /\$0/);
  assert.match(c, /daily_usd/);
  assert.match(c, /Kill switch/);
  assert.match(c, /agenda off/);
});

test("the build plan is ordered and small, and each build says what done is and what it tests", () => {
  const builds = section(10).split(/\n### (?=Build \d)/).slice(1);
  assert.ok(builds.length >= 6 && builds.length <= 14, `${builds.length} builds`);
  builds.forEach((b, i) => {
    assert.ok(b.startsWith(`Build ${i + 1}.`), `build ${i + 1} is out of order`);
    assert.ok(b.includes("- Done when:"), `build ${i + 1} doesn't say what done looks like`);
    assert.ok(b.includes("- Tests:"), `build ${i + 1} names no tests`);
  });
  // Nothing sends before batching and rate limits exist.
  const at = (re: RegExp) => builds.findIndex((b) => re.test(b.split("\n")[0]!));
  assert.ok(at(/silent/) < at(/Asks/) && at(/Asks/) < at(/Ship re-offers/));
});

test("the code it names exists", () => {
  const paths = new Set([...doc.matchAll(/\bsrc\/[\w/.-]+\.ts\b/g)].map((m) => m[0]));
  assert.ok(paths.size >= 8);
  // agenda.ts is the file the plan proposes, not one that exists yet.
  for (const p of paths) if (!p.endsWith("/agenda.ts")) assert.ok(existsSync(join(root, p)), `names ${p}, which doesn't exist`);
});

test("it is linked from the README, and its local links resolve", () => {
  assert.match(read("README.md"), /\]\(docs\/proactive-loop-plan\.md\)/);
  const links = [...doc.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]!).filter((r) => !/^[a-z]+:/i.test(r));
  assert.ok(links.length >= 3);
  for (const l of links) assert.ok(existsSync(join(root, dirname(DOC), l)), `links to ${l}, which doesn't exist`);
});

test("no tokens, contact details, addresses or keys", () => {
  assert.doesNotMatch(doc, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/i, "an email address");
  assert.doesNotMatch(doc, /\+?\d[\d ()-]{8,}\d/, "a phone number");
  assert.doesNotMatch(doc, /0x[0-9a-fA-F]{40}/, "a wallet address");
  assert.doesNotMatch(doc, /\b(?!127\.0\.0\.1\b)\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, "an IP address");
  assert.doesNotMatch(doc, /sk-ant-|AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY|age1[0-9a-z]{20,}/, "a key");
  // Real names are checked repo-wide by test/no-real-names.test.ts.
});
