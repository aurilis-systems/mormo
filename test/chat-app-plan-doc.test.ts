import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// docs/chat-app-plan.md scopes a separate, public, end-to-end encrypted chat app for the owner
// and friends. These checks keep the parts the owner asked for, the security and retention
// promises it makes, the placeholder name (the owner picks the real one), an acceptance test on
// every build, working links, and keep tokens, addresses and keys out of it: it's pushed to GitHub.

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (f: string) => readFileSync(join(root, f), "utf8");
const doc = read("docs/chat-app-plan.md");

/** The text of a numbered "## N." section, up to the next "## ". */
function section(n: number): string {
  const start = doc.indexOf(`\n## ${n}.`);
  assert.ok(start !== -1, `docs/chat-app-plan.md has no section ${n}`);
  const end = doc.indexOf("\n## ", start + 1);
  return doc.slice(start, end === -1 ? undefined : end);
}

const TITLES = [
  "Goals and non-goals",
  "Threat model",
  "Stack options and recommendation",
  "Architecture and isolation",
  "End-to-end encryption design",
  "Accounts, enrollment and usernames",
  "Data model",
  "API sketch",
  "Deletion, retention and logging",
  "Backup policy",
  "Abuse controls",
  "Build plan",
  "Open questions for the owner",
];

test("the plan has every section, in order, ending with open questions", () => {
  TITLES.forEach((t, i) => assert.match(section(i + 1), new RegExp(`^\\n## ${i + 1}\\. ${t}`)));
  assert.equal(doc.indexOf(`\n## ${TITLES.length + 1}.`), -1, "nothing after the open questions");
  const questions = section(TITLES.length).split("\n").filter((l) => /^\d+\. /.test(l));
  assert.ok(questions.length >= 5, `${questions.length} open questions`);
});

test("it uses the placeholder name and invents no branding", () => {
  assert.match(doc, /^# Chat app: /);
  assert.match(doc, /"the chat app"/);
  assert.match(section(13), /The name\./);
});

test("encryption uses a vetted protocol, never hand-rolled, with keys kept on the client", () => {
  const stack = section(3);
  assert.match(stack, /Never hand-rolled crypto/);
  assert.match(stack, /RFC 9420/);
  assert.match(stack, /Recommendation: A/);
  assert.match(stack, /vodozemac/);
  assert.match(stack, /USD/, "a rough cost");
  assert.match(section(5), /Private keys\s+never leave the browser/);
  assert.match(section(5), /Safety numbers/);
});

test("the threat model is honest about what stays visible", () => {
  const tm = section(2);
  for (const p of [/Metadata in flight/, /Operator-served JavaScript could be malicious/, /published/, /Lost device means lost history/, /safety number/i, /re-enroll/i, /Push services/]) {
    assert.match(tm, p);
  }
  assert.match(tm, /does not make it impossible/);
});

test("isolation: own user, process and database, no access to Mormo, systemd hardening, TLS proxy", () => {
  const iso = section(4);
  for (const p of [/Own OS user/, /Own process/, /Own database and keys/, /InaccessiblePaths=/, /ProtectSystem=strict/, /NoNewPrivileges=yes/, /loopback/, /TLS/, /HSTS/, /Content-Security-Policy/]) {
    assert.match(iso, p);
  }
  // Firewall and unit changes are the owner's by hand: deploy/ is refused to the builder.
  assert.match(iso, /by hand \(`deploy\/` is theirs\)/);
});

test("enrollment: owner-minted, single-use, expiring links, approved by code, token kept from the model", () => {
  const en = section(6);
  assert.match(en, /needs the owner's approval, checked by code/);
  assert.match(en, /never shown to the model/);
  assert.match(en, /stores only their SHA-256/);
  assert.match(en, /single-use and expire/);
  assert.match(en, /URL fragment/);
  assert.match(en, /unique constraint decides "first come"/);
  assert.match(en, /Reserved, never available/);
  assert.match(en, /Passkey only/);
});

test("retention: delete on delivery, a hard TTL, nothing logged, no IPs on disk, no analytics", () => {
  const ret = section(9);
  for (const p of [/acked it, or 24 hours/, /disappearing timer/, /The queue is in RAM/, /secure_delete/, /No message content in logs, ever/, /No IP logging/, /No analytics/, /10 minutes, memory only/]) {
    assert.match(ret, p);
  }
  assert.match(section(10), /Never backed up:.*queue\.db/);
  // The queue table never gets a plaintext or IP column.
  const model = section(7);
  const sql = model.indexOf("```sql", model.indexOf("queue.db"));
  const queue = model.slice(sql, model.indexOf("\n```\n", sql));
  assert.match(queue, /CREATE TABLE messages/);
  assert.doesNotMatch(queue, /\b(?:ip|plaintext|body|user_agent)\b/i);
});

test("abuse: rate limits, invite revocation, and a ban that needs no content", () => {
  const ab = section(11);
  assert.match(ab, /Rate limits/);
  assert.match(ab, /revoke unused/);
  assert.match(ab, /Ban without reading content/);
  assert.match(section(8), /no command that returns messages/);
});

test("the build plan is ordered, small, and each build has an acceptance test", () => {
  const builds = section(12).split(/\n### (?=Build \d)/).slice(1);
  assert.ok(builds.length >= 8 && builds.length <= 14, `${builds.length} builds`);
  builds.forEach((b, i) => {
    assert.ok(b.startsWith(`Build ${i + 1}.`), `build ${i + 1} is out of order`);
    assert.ok(b.includes("Acceptance test:"), `build ${i + 1} has no acceptance test`);
  });
  // 1:1 text comes before groups, and text before files.
  const at = (re: RegExp) => builds.findIndex((b) => re.test(b.split("\n")[0]!));
  assert.ok(at(/1:1 text/) < at(/groups/i) && at(/groups/i) < at(/files/i));
});

test("it is linked from the README, and its local links resolve", () => {
  assert.match(read("README.md"), /\]\(docs\/chat-app-plan\.md\)/);
  const links = [...doc.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]!).filter((r) => !/^[a-z]+:/i.test(r));
  assert.ok(links.length >= 3);
  for (const l of links) assert.ok(existsSync(join(root, dirname("docs/chat-app-plan.md"), l)), `links to ${l}, which doesn't exist`);
});

test("no tokens, contact details, addresses or keys", () => {
  assert.doesNotMatch(doc, /[?&]k=[A-Za-z0-9_-]{8,}/, "a signed link");
  assert.doesNotMatch(doc, /(?:join#|enroll\/)[A-Za-z0-9_-]{20,}/, "a one-time token");
  assert.doesNotMatch(doc, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/i, "an email address");
  assert.doesNotMatch(doc, /\+?\d[\d ()-]{8,}\d/, "a phone number");
  assert.doesNotMatch(doc, /0x[0-9a-fA-F]{40}/, "a wallet address");
  assert.doesNotMatch(doc, /\b(?!127\.0\.0\.1\b)\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, "an IP address");
  assert.doesNotMatch(doc, /sk-ant-|AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY|age1[0-9a-z]{20,}/, "a key");
  // Real names are checked repo-wide by test/no-real-names.test.ts.
});
