import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

// docs/app-not-signal-plan.md scopes moving Mormo's channel from Signal to the private app.
// These checks keep its file:line references pointing at real lines, keep the six parts the
// owner asked for and the security properties it promises, tie it to the docs that link it, and
// keep contact details, addresses and keys out of it: the plan is pushed to GitHub.

const root = new URL("../", import.meta.url);
const read = (f: string) => readFileSync(new URL(f, root), "utf8");
const doc = read("docs/app-not-signal-plan.md");

/** The text of a numbered "## N." section, up to the next "## ". */
function section(n: number): string {
  const start = doc.indexOf(`\n## ${n}.`);
  assert.ok(start !== -1, `docs/app-not-signal-plan.md has no section ${n}`);
  const end = doc.indexOf("\n## ", start + 1);
  return doc.slice(start, end === -1 ? undefined : end);
}

test("the plan has the six sections the owner asked for", () => {
  const titles = ["Inventory", "Target design", "Security", "Migration with no lockout", "Build plan", "Open questions"];
  titles.forEach((t, i) => assert.match(section(i + 1), new RegExp(`^\\n## ${i + 1}\\. ${t}`)));
});

test("it is linked from the README and the architecture doc, and builds on the generalization plan", () => {
  assert.match(read("README.md"), /\]\(docs\/app-not-signal-plan\.md\)/);
  assert.match(read("docs/architecture.md"), /\]\(app-not-signal-plan\.md\)/);
  assert.match(doc, /\]\(generalization-plan\.md\)/);
});

test("every cited source file exists, with no line numbers", () => {
  const refs = [...doc.matchAll(/`((?:src|test)\/[\w./-]+\.ts)`/g)];
  assert.ok(refs.length > 40, "the inventory should cite the code");
  for (const [, file] of refs) assert.ok(existsSync(new URL(file!, root)), `${file} doesn't exist`);
  assert.doesNotMatch(doc, /\.ts:\d/, "cite the file and name the symbol: line numbers go stale and freeze the code's layout");
});

test("the inventory covers every area the owner listed", () => {
  const inv = section(1);
  for (const c of "ABCDEFGHIJKL") assert.match(inv, new RegExp(`\\n### ${c}\\. `), `inventory has no area ${c}`);
  for (const topic of [/Inbound/, /Outbound/, /voice notes/i, /Approvals by code/, /nudge/i, /Alerts/, /Reminders/, /brief/i, /send_file/, /Mac chat window/, /identity/i, /iMessage/]) {
    assert.match(inv, topic, `inventory doesn't cover ${topic}`);
  }
});

test("the code the inventory relies on is still in the files it names", () => {
  const has = (file: string, re: RegExp) => assert.match(read(file), re, file);
  has("src/channels/types.ts", /export interface Channel/);
  has("src/channels/signal.ts", /export function isOwner/);
  has("src/channels/multi.ts", /export class MultiChannel/);
  has("src/agent/actions.ts", /TTL_MS = 30 \* 60_000/);
  has("src/agent/actions.ts", /export function parseReply/);
  has("src/agent/agent.ts", /export function asMessage/);
  has("src/tools/index.ts", /name: "send_file"/);
  has("src/dash.ts", /export class DashChannel/);
  has("src/agent/prompt.ts", /end-to-end encrypted messaging channel/);
  has("src/bot/passkey.ts", /wrong origin/);
});

test("the target design keeps approval semantics and makes Signal and iMessage optional", () => {
  const design = section(2);
  for (const p of [/mormo\.pasiphae\.io|PWA/, /web push/i, /passkey/i, /30-minute expiry/, /select\(\)/, /MediaRecorder/, /file_publish/, /Mac window/, /off by default|by default/]) {
    assert.match(doc.slice(0, doc.indexOf("\n## 3.")), p);
  }
  assert.match(design, /Signal and iMessage as adapters/);
  assert.match(design, /Typed codes are accepted only from an adapter/);
});

test("the security section keeps the properties and weighs remote access", () => {
  const sec = section(3);
  assert.match(sec, /Approvals stay code-checked/);
  assert.match(sec, /Untrusted content stays wrapped/);
  assert.match(sec, /Nothing private leaves the server/);
  assert.match(sec, /A session alone can't approve/);
  assert.match(sec, /Stay tailnet-only/);
  assert.match(sec, /A public login/);
  assert.match(sec, /Origin/);
  assert.match(sec, /RFC 8291/);
});

test("every migration stage has a rollback", () => {
  const rows = section(4).split("\n").filter((l) => /^\| [1-4]\. /.test(l));
  assert.equal(rows.length, 4);
  for (const r of rows) assert.ok(r.split("|").at(-2)!.trim().length > 0, `no rollback in ${r.slice(0, 40)}`);
});

test("the build plan is ordered, and each build has tests, what it touches and a done check", () => {
  const builds = section(5).split(/\n### (?=Build \d)/).slice(1);
  assert.ok(builds.length >= 6 && builds.length <= 10, `${builds.length} builds`);
  builds.forEach((b, i) => {
    assert.ok(b.startsWith(`Build ${i + 1}.`), `build ${i + 1} is out of order`);
    for (const label of ["Tests:", "Touches:", "Owner by hand:", "Done when:"]) assert.ok(b.includes(label), `build ${i + 1} has no ${label}`);
  });
  // Deploy units are the owner's to change; the plan must say so where Signal goes off.
  assert.match(builds.at(-1)!, /deploy\//);
});

test("no signed links, tokens, contact details, addresses or keys", () => {
  assert.doesNotMatch(doc, /[?&]k=[A-Za-z0-9_-]{8,}/, "a signed link");
  assert.doesNotMatch(doc, /\/(?:s|bot\/enroll|app\/enroll)\/[A-Za-z0-9_-]{20,}/, "a one-time token");
  assert.doesNotMatch(doc, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/i, "an email address");
  assert.doesNotMatch(doc, /\+?\d[\d ()-]{8,}\d/, "a phone number");
  assert.doesNotMatch(doc, /0x[0-9a-fA-F]{40}/, "a wallet address");
  assert.doesNotMatch(doc, /\b(?!127\.0\.0\.1\b)\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, "an IP address");
  assert.doesNotMatch(doc, /sk-ant-|AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY|age1[0-9a-z]{20,}/, "a key");
  // Real names are checked repo-wide by test/no-real-names.test.ts, by hash, so they aren't
  // spelled out here.
});
