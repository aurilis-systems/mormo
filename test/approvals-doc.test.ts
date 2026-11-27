import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TOOLS } from "../src/tools/index.js";

// docs/approvals.md tells the owner what needs their OK. These checks keep its tool lists tied
// to the tool definitions, so a new gated tool, or one whose gating changes, fails here until
// the doc says so.

const doc = readFileSync(new URL("../docs/approvals.md", import.meta.url), "utf8");
const byName = new Map(TOOLS.map((t) => [t.name, t]));

/** The text of a numbered "## N." section, up to the next "## ". */
function section(n: number): string {
  const start = doc.indexOf(`\n## ${n}.`);
  assert.ok(start !== -1, `docs/approvals.md has no section ${n}`);
  const end = doc.indexOf("\n## ", start + 1);
  return doc.slice(start, end === -1 ? undefined : end);
}

/** Tool names written in backticks in some text (other backticked words are ignored). */
const toolsIn = (text: string) => new Set([...text.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]!).filter((n) => byName.has(n)));

const always = toolsIn(section(3));
const conditional = toolsIn(section(4));
const never = toolsIn(section(5));

test("every tool that can ask for approval is listed as always or conditionally gated", () => {
  const missing = TOOLS.filter((t) => t.confirm && !always.has(t.name) && !conditional.has(t.name)).map((t) => t.name);
  assert.deepEqual(missing, []);
});

test("tools listed as gated can ask, and always-gated ones don't skip on missing private data", () => {
  for (const name of [...always, ...conditional]) assert.ok(byName.get(name)!.confirm, `${name} is listed as gated but has no approval`);
  for (const name of always) assert.ok(!byName.get(name)!.autoApproveWhenNoPrivateData, `${name} skips approval without private data; it's conditional`);
});

test("conditionally gated tools have a condition in the code", () => {
  for (const name of conditional) {
    const t = byName.get(name)!;
    assert.ok(t.needsApproval || t.autoApproveWhenNoPrivateData, `${name} has no condition; it's always gated`);
  }
  // The private-data rule, stated per tool in the doc.
  for (const t of TOOLS.filter((t) => t.autoApproveWhenNoPrivateData)) assert.ok(conditional.has(t.name), `${t.name} skips approval without private data`);
});

test("no tool is listed as both always and conditionally gated", () => {
  assert.deepEqual([...always].filter((n) => conditional.has(n)), []);
});

test("tools listed as never gated have no approval", () => {
  // A gated tool named there is an ungated case of it (bot_control's pause, a private
  // file_publish) or a pointer to section 4; sections 3 and 4 already cover it.
  for (const name of never) if (!always.has(name) && !conditional.has(name)) assert.ok(!byName.get(name)!.confirm, `${name} is listed as never gated but can ask`);
});

test("the owner-direct list matches the tools marked ownerOnly", () => {
  const sub = section(6);
  const list = sub.slice(sub.indexOf("### Owner-direct only"), sub.indexOf("### The legal check"));
  const expected = TOOLS.filter((t) => t.ownerOnly).map((t) => t.name).sort();
  assert.deepEqual([...toolsIn(list)].sort(), expected);
});
