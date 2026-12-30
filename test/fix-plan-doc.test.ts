import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The audit and the fix plan point at code by file. A reference to a missing file is a bug.

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");

test("AUDIT.md and fix-plan.md: every cited file exists, with no line numbers", () => {
  // Tests the plan proposes, not written yet.
  const planned = new Set(["test/net.test.ts", "test/pages.test.ts"]);
  for (const doc of ["docs/AUDIT.md", "docs/fix-plan.md"]) {
    const refs = [...read(doc).matchAll(/`((?:src|test|deploy|docs|scripts)\/[\w./-]+\.\w+)`/g)];
    assert.ok(refs.length > 20, `${doc} should cite the code`);
    for (const [, file] of refs) if (!planned.has(file!)) assert.ok(existsSync(join(ROOT, file!)), `${doc} cites ${file}, which doesn't exist`);
    assert.doesNotMatch(read(doc), /`[\w./-]+\.(?:ts|sh):\d/, `${doc}: line numbers go stale; name the symbol`);
  }
});

test("fix-plan.md: pipeline safety first, and every build says scope, files, risk, tests and done", () => {
  const doc = read("docs/fix-plan.md");
  const builds = doc.split("\n### ").slice(1);
  assert.ok(builds.length >= 10, "one build per fix group");
  // Builds are numbered in order, so "after build 3" means what it says.
  assert.deepEqual(builds.map((b) => Number(/^(\d+)\./.exec(b)?.[1])), builds.map((_, i) => i + 1));
  assert.match(builds[0]!, /^1\. A ship waits for running builds instead of killing them/);
  assert.match(builds[1]!, /^2\. Killed builds get marked failed/);
  for (const b of builds) {
    for (const field of ["Scope", "Files", "Risk", "Tests", "Done when"])
      assert.match(b, new RegExp(`\\*\\*${field}:\\*\\*`), `build "${b.split("\n")[0]}" has no ${field}`);
  }
});

test("AUDIT.md: every finding has a status on current main", () => {
  const doc = read("docs/AUDIT.md");
  const status = doc.slice(doc.indexOf("\n## 6."));
  assert.ok(status.length > 100, "section 6 holds the status");
  const ids = new Set([...doc.slice(0, doc.indexOf("\n## 6.")).matchAll(/^\| ([RDXNAVPL]\d+) \|/gm)].map((m) => m[1]!));
  for (const id of ids) assert.match(status, new RegExp(`\\| ${id} \\| (Fixed|Open|Obsolete|Partly fixed)`), `no status for ${id}`);
});
