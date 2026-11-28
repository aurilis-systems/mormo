import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The audit and the fix plan point at code by `file:line`. Those references are the whole
// point of the status column, so one that names a missing file or a line past the end is a bug.

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");

/** Every `path:line` or `path:line-line` inside backticks, for repo paths. */
function lineRefs(doc: string): { file: string; line: number }[] {
  const refs: { file: string; line: number }[] = [];
  for (const m of read(doc).matchAll(/`((?:src|test|deploy|docs|scripts)\/[\w./-]+):(\d+)(?:-(\d+))?`/g))
    refs.push({ file: m[1]!, line: Number(m[3] ?? m[2]) });
  return refs;
}

test("AUDIT.md and fix-plan.md: every file:line reference points at a real line", () => {
  for (const doc of ["docs/AUDIT.md", "docs/fix-plan.md"]) {
    const refs = lineRefs(doc);
    assert.ok(refs.length > 20, `${doc} should cite code by file:line`);
    for (const { file, line } of refs) {
      assert.ok(existsSync(join(ROOT, file)), `${doc} cites ${file}, which doesn't exist`);
      const lines = read(file).split("\n").length;
      assert.ok(line >= 1 && line <= lines, `${doc} cites ${file}:${line}, past its ${lines} lines`);
    }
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
