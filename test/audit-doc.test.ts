import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const headings = (doc: string) => doc.split("\n## ").map((s) => s.split("\n")[0]);

// The audit is for the owner first: a plain summary must lead, before any tables.
test("docs/AUDIT.md opens with the owner summary and has a refactor plan", () => {
  const doc = read("docs/AUDIT.md");
  const sections = headings(doc);
  assert.match(sections[1] ?? "", /^Summary for the owner/);
  assert.ok(doc.indexOf("|") > doc.indexOf("## 1."), "no tables before the summary ends");
  assert.ok(sections.some((s) => s.startsWith("3. Refactor plan")));
  // Numbered sections in order, so "see section 5" means what it says.
  const numbered = sections.map((s) => /^(\d+)\./.exec(s ?? "")?.[1]).filter(Boolean).map(Number);
  assert.deepEqual(numbered, [1, 2, 3, 4, 5, 6]);
  assert.ok(sections.some((s) => s.startsWith("5. Re-check after #36, #37 and #38")));
  assert.ok(sections.some((s) => s.startsWith("6. Status on current main")));
  // The plan of record is fix-plan.md; the audit points there rather than keeping a second one.
  assert.match(doc, /\]\(fix-plan\.md\)/);
});

// The Signal doc is read by a non-engineer first: plain sections lead, technical detail follows.
test("docs/SIGNAL.md leads in plain language and ends with a ranked fix list", () => {
  const doc = read("docs/SIGNAL.md");
  const sections = headings(doc);
  assert.match(sections[1] ?? "", /^In plain words/);
  assert.ok(doc.indexOf("`") > doc.indexOf("\n## ", doc.indexOf("## In plain words") + 1), "no code before the plain part ends");
  for (const topic of ["Approvals", "Message length", "Restarts", "Security", "Known weaknesses"]) {
    assert.ok(sections.some((s) => s?.includes(topic)), `missing a section on ${topic}`);
  }
  const fixes = doc.slice(doc.indexOf("Ranked fix list"));
  assert.match(fixes, /\n1\. /, "the fix list is numbered");
});
