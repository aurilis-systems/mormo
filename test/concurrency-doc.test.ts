import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// docs/concurrency-audit.md points at specific files and functions as the causes of each race.
// These keep those pointers real as the code moves, and keep the doc's shape (symptoms, then a
// numbered fix list) so the next audit can be compared with it. When a fix from its list lands,
// the code below stops matching and the audit has to be updated with it. It's in the public repo.

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const doc = readFileSync(join(ROOT, "docs/concurrency-audit.md"), "utf8");
const src = (f: string) => readFileSync(join(ROOT, f), "utf8");

test("concurrency audit: every repo path it names exists", () => {
  const paths = new Set([...doc.matchAll(/`((?:src|test|deploy|docs)\/[\w./-]+\.(?:ts|sh|md|service|path))`/g)].map((m) => m[1]!));
  assert.ok(paths.size >= 8, "names the files it's about");
  for (const p of paths) assert.ok(existsSync(join(ROOT, p)), `the audit names ${p}, which doesn't exist`);
});

test("concurrency audit: the code it blames is still there", () => {
  // [file, what the code says, how the audit names it]
  const where: [string, string, string][] = [
    ["src/selfedit.ts", "tidyQueue()", "tidyQueue"],
    ["src/selfedit.ts", "markTold(", "markTold"],
    ["src/selfedit.ts", "export function shipSummary", "shipSummary"],
    ["src/changes.ts", "watch(now: number)", "Changes.watch"],
    ["src/changes.ts", "selfedit.timed_out.", "selfedit.timed_out.<id>"],
    ["src/changes.ts", "BUILD_TIMEOUT_MS = 60 * 60_000", "`BUILD_TIMEOUT_MS` (60 minutes)"],
    ["src/changes.ts", "marked failed.", '"marked failed"'],
    ["src/ops.ts", "timedOut(", "`timedOut` in `src/ops.ts`"],
    ["src/agent/actions.ts", "WHERE code = ? AND status = 'pending'", "WHERE status = 'pending'"],
    ["src/tools/selfedit.ts", "i.__summary = shipSummary", "__summary"],
    ["deploy/selfedit/mormo-builder.service", "Conflicts=mormo-shipper.service", "Conflicts="],
    ["deploy/selfedit/mormo-shipper.service", "Conflicts=mormo-builder.service", "works both ways"],
    ["deploy/selfedit/mormo-builder.path", "PathChanged=/var/lib/mormo-jobs/queue", "PathChanged="],
    ["deploy/selfedit/mormo-shipper.path", "PathExistsGlob=/var/lib/mormo-jobs/approved/*.json", "PathExistsGlob="],
    ["deploy/selfedit/shipper.sh", "systemctl stop mormo-builder.service", "systemctl stop mormo-builder.service"],
    ["deploy/selfedit/shipper.sh", "main changed since this was built; ask Mormo to rebuild it", "main changed since this was built"],
    ["deploy/selfedit/builder.sh", '[ -e "$out" ] && continue', '[ -e "$out" ] && continue'],
    ["deploy/selfedit/builder.sh", "timeout 45m claude", "timeout 45m"],
    // Symptom 8: the builder reads only .result from claude.json and calls an empty diff no_change.
    ["deploy/selfedit/builder.sh", `jq -r '.result // ""' "$out/claude.json"`, "`.result`"],
    ["deploy/selfedit/builder.sh", 'status:"no_change"', "`no_change`"],
    ["src/changes.ts", "the builder made no changes.", '"the builder made no changes"'],
    // Symptom 7: #81's startup check skips builds that already timed out.
    ["src/shipqueue.ts", "if (j.status !== \"building\" || kvGet(this.db, `selfedit.timed_out.${j.id}`)", "only if it hasn't\nalready timed out"],
  ];
  for (const [file, code, named] of where) {
    assert.ok(doc.includes(named), `the audit should name ${named}`);
    assert.ok(src(file).includes(code), `${file} no longer has ${code}; update docs/concurrency-audit.md`);
  }
  // SelfEdit.jobs() still ignores the timeout flag, which is why code_changes says "building".
  const jobs = src("src/selfedit.ts").match(/\n {2}jobs\(\)[\s\S]*?\n {2}\}\n/)?.[0] ?? "";
  assert.ok(jobs.length > 0, "SelfEdit.jobs() is where the audit says");
  assert.doesNotMatch(jobs, /timed_out|timedOut/, "jobs() reads the timeout flag now; update symptom 2 and fix 6");
  // The builder still doesn't look at is_error, which is why #73–#75 said no_change.
  assert.doesNotMatch(src("deploy/selfedit/builder.sh"), /is_error/, "builder.sh checks is_error now; update symptom 8 and fix 11");
});

test("concurrency audit: keeps the original findings and adds this morning's", () => {
  // The two-way conflict, #50, and the builds a ship stopped.
  assert.match(doc, /#50 never shipped/);
  assert.match(doc, /\| #8, #26, #28, #45, #54, #62, #64, #72 \| \*\*building\*\*, forever/);
  for (const row of ["| #8 |", "| #26 |", "| #45 |", "| #54 |", "| #62 |", "| #64 |", "| #72 |", "| #28 |"]) assert.ok(doc.includes(row), `no timing row ${row}`);
  // #62 was stopped by #61's ship, #64 by #63's: the reflog and outcome times say so.
  assert.match(doc, /\| #62 \| 11-28 10:10:00 \| #61 shipped 10:12:26/);
  assert.match(doc, /\| #64 \| 11-28 10:23:02 \| #63 shipped 10:25:40/);
  assert.match(doc, /#54 had said "building" for 6 h 32 min/);
  // Three ships from one base, one landed.
  assert.match(doc, /06:38–06:39 local you approved #65, #66 and #67/);
  assert.match(doc, /11:39:18 \(06:39:18 local\) #65 shipped/);
  assert.match(doc, /Are ships queued\?\*\* No/);
  assert.match(doc, /Does a ship rebase and re-test if main moved\?\*\* No/);
});

test("concurrency audit: adds the afternoon's findings", () => {
  // #72 was stopped by #71's ship at 07:51 local and said "building" until the timeout.
  assert.match(doc, /\| #72 \| 11-28 12:50:25 \| #71 shipped 12:52:09/);
  assert.match(doc, /About 12:51 \(07:51 local\) you approve #71/);
  assert.match(doc, /#62 and #64 still say "building"/);
  // #73–#75 errored on the spend limit and were reported as no_change, with the error hidden.
  assert.match(doc, /\| #73, #74, #75 \| \*\*no_change\*\*, \$0/);
  assert.match(doc, /"is_error": true/);
  assert.match(doc, /You have reached your specified API usage limits/);
  assert.match(doc, /Builds that error out should be `failed`/);
  // #69, this audit's first rebuild, was refused alongside #68.
  assert.match(doc, /\| #69 \| ready, base `2534c78` \| failed: "main changed"/);
});

test("concurrency audit: eight symptoms, then the proposals, then a numbered fix list", () => {
  for (let n = 1; n <= 8; n++) assert.match(doc, new RegExp(`\\n### Symptom ${n}: `), `no section for symptom ${n}`);
  const fixes = doc.slice(doc.indexOf("\n## 7. Fixes"));
  assert.ok(fixes.length > 100, "has the fix list");
  const numbers = [...fixes.matchAll(/^(\d+)\. \*\*/gm)].map((m) => Number(m[1]));
  assert.deepEqual(numbers, numbers.map((_, i) => i + 1), "fixes are numbered in order");
  assert.ok(numbers.length >= 10, "a fix for each finding");
  for (const block of fixes.split(/\n(?=\d+\. \*\*)/).slice(1)) {
    assert.match(block, /\*\*Size:\*\* (XS|S|M)/, "each fix has a size");
    if (!block.startsWith("12.")) assert.match(block, /\*\*Fix:\*\*/, "each fix says what to do");
  }
  // Each of today's findings has a fix: preemption both ways, interrupted builds, no queue/rebase,
  // the kv-only timeout, and errored builds reported as no_change.
  assert.match(fixes, /write\s+`failed` with stage `claude` and the error/);
  assert.match(fixes, /drop `Conflicts=` from both units/);
  assert.match(fixes, /waits for the builder to go idle/);
  assert.match(fixes, /no-model rebase build/);
  assert.match(fixes, /apply the flag in `SelfEdit.jobs\(\)` and `result\(\)`/);
  // Public repo: no tailnet addresses or signed links.
  assert.doesNotMatch(doc, /\b100\.\d+\.\d+\.\d+\b/);
  assert.doesNotMatch(doc, /[?&](k|sig|token)=/);
});
