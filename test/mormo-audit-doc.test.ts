import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TOOLS } from "../src/tools/index.js";

// docs/mormo-audit.md is the inventory, and docs/aurilis-parity-instructions.md builds on it.
// Both are read on a phone first, so a plain summary leads; the tool inventory is tied to the
// code, so a new tool fails here until the audit lists it.

const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const headings = (doc: string) => doc.split("\n## ").map((s) => s.split("\n")[0]);

/** The text of a numbered "## N." section, up to the next "## ". */
function section(doc: string, n: number): string {
  const start = doc.indexOf(`\n## ${n}.`);
  assert.ok(start !== -1, `no section ${n}`);
  const end = doc.indexOf("\n## ", start + 1);
  return doc.slice(start, end === -1 ? undefined : end);
}

function opensWithSummary(doc: string): void {
  assert.match(headings(doc)[1] ?? "", /^Summary for the owner/);
  assert.ok(doc.indexOf("\n|") > doc.indexOf("\n## 1."), "no tables before the summary ends");
}

function numberedInOrder(doc: string, count: number): void {
  const numbered = headings(doc).map((s) => /^(\d+)\./.exec(s ?? "")?.[1]).filter(Boolean).map(Number);
  assert.deepEqual(numbered, Array.from({ length: count }, (_, i) => i + (numbered[0] ?? 1)));
}

test("mormo-audit.md opens with the owner summary and keeps its sections in order", () => {
  const doc = read("docs/mormo-audit.md");
  opensWithSummary(doc);
  numberedInOrder(doc, 9);
  for (const topic of ["Tools by area", "Background loops", "Approvals and safety", "Channels", "Portal", "Standing tasks", "Self-edit", "Half-built"]) {
    assert.ok(headings(doc).some((s) => s?.includes(topic)), `missing a section on ${topic}`);
  }
});

test("mormo-audit.md lists every registered tool, and only real ones", () => {
  const tools = section(read("docs/mormo-audit.md"), 2);
  const named = new Set([...tools.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]!));
  const missing = TOOLS.map((t) => t.name).filter((n) => !named.has(n));
  assert.deepEqual(missing, []);
  // Server tools (web_search and friends) are named in the prose, not the table.
  const table = tools.slice(tools.indexOf("\n|"));
  const known = new Set(TOOLS.map((t) => t.name));
  const unknown = [...table.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]!).filter((n) => !known.has(n));
  assert.deepEqual(unknown, []);
});

test("aurilis-parity-instructions.md is self-contained: summary, step 0, gap table, decisions, build order", () => {
  const doc = read("docs/aurilis-parity-instructions.md");
  opensWithSummary(doc);
  numberedInOrder(doc, 6);
  // The repo couldn't be read from the sandbox; the doc must say so and say what to read.
  assert.match(headings(doc)[1] ?? "", /Summary/);
  assert.match(doc.slice(0, doc.indexOf("\n## 1.")), /couldn't reach GitHub/);
  for (const f of ["PRINCIPLES.md", "CLAUDE.md", "docs/backlog.md", "rfcs/"]) assert.ok(section(doc, 2).includes(f), `step 0 doesn't name ${f}`);

  const gap = section(doc, 3);
  assert.match(gap, /\| # \| Mormo feature \|.*\| Aurilis status \|/);
  const rows = gap.split("\n").filter((l) => /^\| \d+ \|/.test(l));
  assert.equal(rows.length, 30, "the summary says 30 rows");

  const decisions = section(doc, 4).toLowerCase();
  for (const topic of ["approvals", "secrets", "legal check", "no-creative-work rule"]) assert.ok(decisions.includes(topic), `no copy-or-not decision on ${topic}`);

  const order = section(doc, 5);
  const steps = [...order.matchAll(/\n(\d+)\. \*\*/g)].map((m) => Number(m[1]));
  assert.deepEqual(steps, Array.from({ length: 20 }, (_, i) => i + 1), "the summary says 20 steps");
  // Every step except the open-ended last one says when it's done.
  const bodies = order.split(/\n\d+\. \*\*/).slice(1, -1);
  for (const [i, b] of bodies.entries()) assert.match(b, /\*Done:\*/, `step ${i + 1} has no done criteria`);
});

test("the two docs point at each other", () => {
  assert.match(read("docs/mormo-audit.md"), /\]\(aurilis-parity-instructions\.md\)/);
  assert.match(read("docs/aurilis-parity-instructions.md"), /\]\(mormo-audit\.md\)/);
});
